// Inventario. Hay dos formas de llevarlo y un producto puede usar cualquiera:
//
//   Propio      El producto se cuenta a si mismo (un refresco, un agua
//               embotellada). Son las columnas stock / stock_min de products.
//
//   Compartido  Un "inventario" aparte (tabla stock_items), por ejemplo
//               "Vaso 1/2 litro", al que se vinculan varios productos: todos
//               los sabores que se sirven en ese vaso. Vender cualquiera
//               descuenta del mismo inventario. Un producto puede estar
//               vinculado a varios (vaso + tapa).
//
// El descuento al cobrar y la devolucion al cancelar estan en orders.js.
const { UserError, requireText, requireInt, nowIso } = require('../errors');

module.exports = function createInventory(db) {
  const productById = db.prepare('SELECT * FROM products WHERE id = ?');
  const itemById = db.prepare('SELECT * FROM stock_items WHERE id = ? AND active = 1');

  function list() {
    const items = db
      .prepare(
        `SELECT i.id, i.name, i.stock, i.stock_min, (i.stock <= i.stock_min) AS low,
                (SELECT COUNT(*) FROM product_stock_items l JOIN products p ON p.id = l.product_id
                  WHERE l.item_id = i.id AND p.active = 1) AS product_count
           FROM stock_items i
          WHERE i.active = 1
          ORDER BY low DESC, i.name COLLATE NOCASE`
      )
      .all();
    const products = db
      .prepare(
        `SELECT p.id, p.name, p.stock, p.stock_min, c.name AS category_name, c.color AS category_color,
                (p.stock <= p.stock_min) AS low
           FROM products p JOIN categories c ON c.id = p.category_id
          WHERE p.active = 1 AND p.track_stock = 1
          ORDER BY low DESC, p.name COLLATE NOCASE`
      )
      .all();
    // Productos del menu que al venderse no descuentan de nada: ni llevan
    // inventario propio ni estan vinculados a uno compartido. Muchos son asi a
    // proposito (un sandwich no lleva vaso); la lista sirve para notar el que
    // se quedo sin vincular por descuido, porque ese se vende sin dejar rastro.
    const untracked = db
      .prepare(
        `SELECT p.id, p.name, c.name AS category_name, c.color AS category_color
           FROM products p JOIN categories c ON c.id = p.category_id
          WHERE p.active = 1 AND p.track_stock = 0
            AND NOT EXISTS (SELECT 1 FROM product_stock_items l
                              JOIN stock_items i ON i.id = l.item_id AND i.active = 1
                             WHERE l.product_id = p.id)
          ORDER BY c.sort, c.id, p.name COLLATE NOCASE`
      )
      .all();
    return { items, products, untracked };
  }

  // Cuanto cambia el stock. type: 'purchase' suma qty, 'waste' resta qty,
  // 'count' deja el stock en qty (corrige contra lo que hay fisicamente).
  function change(type, qty, current) {
    if (type === 'purchase') return { delta: requireInt(qty, 'La cantidad', { min: 1, max: 100000 }), reason: 'purchase' };
    if (type === 'waste') return { delta: -requireInt(qty, 'La cantidad', { min: 1, max: 100000 }), reason: 'waste' };
    if (type === 'count') return { delta: requireInt(qty, 'El conteo', { min: 0, max: 100000 }) - current, reason: 'adjust' };
    throw new UserError('Ajuste no válido.');
  }

  // ---------- Inventario propio de un producto ----------
  const adjust = db.transaction(({ productId, type, qty }) => {
    const product = productById.get(productId);
    if (!product || !product.track_stock) throw new UserError('Ese producto no lleva inventario.');
    const { delta, reason } = change(type, qty, product.stock);
    if (delta !== 0) {
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(delta, productId);
      db.prepare('INSERT INTO stock_movements (product_id, delta, reason, created_at) VALUES (?, ?, ?, ?)').run(
        productId, delta, reason, nowIso()
      );
    }
    return list();
  });

  // ---------- Historial de movimientos (solo lee) ----------
  // Explica como llego un inventario al numero que muestra: cada venta,
  // cancelacion, entrada, merma y conteo, del mas nuevo al mas viejo, con lo
  // que quedo despues de cada uno.
  //   kind 'item'     inventario compartido   (bitacora stock_item_movements)
  //   kind 'product'  inventario propio de un producto   (stock_movements)
  const HISTORY_LIMIT = 80;

  function movements({ kind, id }) {
    const shared = kind === 'item';
    const owner = shared ? db.prepare('SELECT * FROM stock_items WHERE id = ?').get(id) : productById.get(id);
    if (!owner) throw new UserError('Ese inventario ya no existe.');
    const table = shared ? 'stock_item_movements' : 'stock_movements';
    const column = shared ? 'item_id' : 'product_id';

    // Una cuenta con tres aguas deja tres renglones en la bitacora del mismo
    // vaso: aqui se juntan en uno por venta (GROUP BY), con la suma.
    const rows = db
      .prepare(
        `SELECT MAX(id) AS id, reason, order_id, SUM(delta) AS delta, MAX(created_at) AS created_at
           FROM ${table}
          WHERE ${column} = ?
          GROUP BY COALESCE(order_id || '-' || reason, 'm' || id)
          ORDER BY 1 DESC
          LIMIT ?`
      )
      .all(id, HISTORY_LIMIT);

    // "Quedaron": se parte de lo que hay ahora y se camina hacia atras.
    let after = owner.stock;
    for (const row of rows) {
      row.after = after;
      after -= row.delta;
    }

    // En un inventario compartido se muestra la cuenta completa de cada venta.
    // No se intenta decir cuales de sus productos lo usaron: la bitacora no lo
    // guarda, y deducirlo con los vinculos de hoy puede senalar al producto
    // equivocado si los vinculos cambiaron despues de esa venta.
    if (shared) {
      const linesOf = db.prepare('SELECT name, qty FROM order_items WHERE order_id = ? ORDER BY id');
      for (const row of rows) {
        if (row.order_id != null) row.lines = linesOf.all(row.order_id);
      }
    }

    // Resumen de hoy, para cuadrar contra un conteo fisico.
    const today = { sale: 0, cancel: 0, purchase: 0, waste: 0, adjust: 0 };
    const sums = db
      .prepare(
        `SELECT reason, SUM(delta) AS delta FROM ${table}
          WHERE ${column} = ? AND date(created_at, 'localtime') = date('now', 'localtime')
          GROUP BY reason`
      )
      .all(id);
    for (const sum of sums) today[sum.reason] = sum.delta;

    // Piezas en cuentas abiertas (mesas sin cobrar): todavia no se descuentan,
    // porque el inventario baja al cobrar, no al guardar la cuenta.
    const { pending } = db
      .prepare(
        shared
          ? `SELECT COALESCE(SUM(oi.qty * l.qty), 0) AS pending
               FROM order_items oi
               JOIN orders o ON o.id = oi.order_id AND o.status = 'open'
               JOIN product_stock_items l ON l.product_id = oi.product_id
              WHERE l.item_id = ?`
          : `SELECT COALESCE(SUM(oi.qty), 0) AS pending
               FROM order_items oi
               JOIN orders o ON o.id = oi.order_id AND o.status = 'open'
              WHERE oi.product_id = ?`
      )
      .get(id);

    return {
      name: owner.name,
      stock: owner.stock,
      pending,
      rows,
      more: rows.length === HISTORY_LIMIT,
      today: { sold: -(today.sale + today.cancel), purchase: today.purchase, waste: -today.waste, adjust: today.adjust },
    };
  }

  // ---------- Inventario compartido ----------
  function saveItem({ id, name, stockMin }) {
    const cleanName = requireText(name, 'el nombre del inventario', 40);
    requireInt(stockMin || 0, 'El mínimo', { max: 100000 });
    if (id) {
      if (!itemById.get(id)) throw new UserError('Ese inventario ya no existe.');
      db.prepare('UPDATE stock_items SET name = ?, stock_min = ? WHERE id = ?').run(cleanName, stockMin || 0, id);
    } else {
      db.prepare('INSERT INTO stock_items (name, stock_min) VALUES (?, ?)').run(cleanName, stockMin || 0);
    }
    return list();
  }

  // Se desactiva (no se borra) para conservar su historial; sus productos
  // quedan desvinculados y dejan de descontar.
  const removeItem = db.transaction(({ id }) => {
    db.prepare('DELETE FROM product_stock_items WHERE item_id = ?').run(id);
    db.prepare('UPDATE stock_items SET active = 0 WHERE id = ?').run(id);
    return list();
  });

  const adjustItem = db.transaction(({ itemId, type, qty }) => {
    const item = itemById.get(itemId);
    if (!item) throw new UserError('Ese inventario ya no existe.');
    const { delta, reason } = change(type, qty, item.stock);
    if (delta !== 0) {
      db.prepare('UPDATE stock_items SET stock = stock + ? WHERE id = ?').run(delta, itemId);
      db.prepare('INSERT INTO stock_item_movements (item_id, delta, reason, created_at) VALUES (?, ?, ?, ?)').run(
        itemId, delta, reason, nowIso()
      );
    }
    return list();
  });

  // ---------- Vinculos producto <-> inventario compartido ----------
  // Deja a `owner` vinculado exactamente con los ids de `wanted`: quita los
  // que sobran y agrega los que faltan. Los que ya estaban no se tocan.
  function replaceLinks(ownerColumn, otherColumn, ownerId, wanted) {
    if (!Array.isArray(wanted) || wanted.some((id) => !Number.isInteger(id))) throw new UserError('Selección no válida.');
    const current = db.prepare(`SELECT ${otherColumn} AS id FROM product_stock_items WHERE ${ownerColumn} = ?`).all(ownerId).map((r) => r.id);
    const remove = db.prepare(`DELETE FROM product_stock_items WHERE ${ownerColumn} = ? AND ${otherColumn} = ?`);
    const add = db.prepare(`INSERT INTO product_stock_items (${ownerColumn}, ${otherColumn}) VALUES (?, ?)`);
    for (const id of current) if (!wanted.includes(id)) remove.run(ownerId, id);
    for (const id of wanted) if (!current.includes(id)) add.run(ownerId, id);
  }

  function itemProducts({ itemId }) {
    // Solo productos vigentes: uno eliminado no aparece en pantalla y, al
    // guardar la seleccion, su vinculo viejo se quita.
    return db
      .prepare(
        `SELECT l.product_id FROM product_stock_items l JOIN products p ON p.id = l.product_id
          WHERE l.item_id = ? AND p.active = 1`
      )
      .all(itemId)
      .map((r) => r.product_id);
  }

  const setItemProducts = db.transaction(({ itemId, productIds }) => {
    if (!itemById.get(itemId)) throw new UserError('Ese inventario ya no existe.');
    for (const id of productIds || []) if (!productById.get(id)) throw new UserError('Un producto de la selección ya no existe.');
    replaceLinks('item_id', 'product_id', itemId, productIds);
    return list();
  });

  function productItems({ productId }) {
    return db
      .prepare(
        `SELECT l.item_id FROM product_stock_items l JOIN stock_items i ON i.id = l.item_id
          WHERE l.product_id = ? AND i.active = 1`
      )
      .all(productId)
      .map((r) => r.item_id);
  }

  const setProductItems = db.transaction(({ productId, itemIds }) => {
    if (!productById.get(productId)) throw new UserError('Ese producto ya no existe.');
    for (const id of itemIds || []) if (!itemById.get(id)) throw new UserError('Un inventario de la selección ya no existe.');
    replaceLinks('product_id', 'item_id', productId, itemIds);
    return true;
  });

  return { list, adjust, movements, saveItem, removeItem, adjustItem, itemProducts, setItemProducts, productItems, setProductItems };
};
