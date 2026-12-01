// Pantalla de inventario. Dos listas:
//   - Compartido entre productos: un inventario aparte (vaso, tapa, envase) al
//     que se vinculan varios productos; vender cualquiera descuenta de ahi.
//   - Por producto: los productos que se cuentan a si mismos.

import { h, add, fill, call, safe, btn, toast, plural, openModal, confirmDialog, multiSelectDialog, dayAndClock } from '../ui.js';
import { numpadDialog, textDialog } from '../keyboard.js';
import { formDialog } from '../form.js';
import { ordered } from '../order.js';

let root = null;

// Una cantidad de inventario. Puede ser negativa: se vendio mas de lo capturado.
const amount = (n) => (n < 0 ? `−${-n}` : String(n));

export async function mount(container) {
  root = container;
  root.className = 'screen-page';
  paint(await call('inventory.list'));
}

function paint(lists) {
  const { items, products, untracked } = lists;
  const low = items.filter((i) => i.low).length + products.filter((p) => p.low).length;
  const total = items.length + products.length;
  const adjustButtons = (target, kind) => [
    btn('Entrada', () => adjust(target, kind, 'purchase')),
    btn('Merma', () => adjust(target, kind, 'waste')),
    btn('Contar', () => adjust(target, kind, 'count')),
  ];
  // La cantidad es un boton: al tocarla se ve de donde salio ese numero.
  const count = (target, kind) =>
    h('button', { class: `count-btn num big ${target.stock <= 0 ? 'bad' : ''}`, type: 'button', onClick: safe(() => showMovements(target, kind)) }, amount(target.stock));

  fill(root,
    h('header', { class: 'page-head' },
      h('div', null,
        h('h1', null, 'Inventario'),
        h('p', null, total === 0
          ? 'Todavía no se lleva inventario de nada.'
          : low ? `${low === 1 ? '1 inventario está' : `${low} inventarios están`} en su mínimo o por debajo.` : 'Todo está por encima de su mínimo.')),
      btn('Nuevo inventario compartido', createItem, 'btn-primary')),
    total > 0 && h('p', { class: 'muted' }, 'Toca una cantidad para ver sus movimientos: qué venta la bajó, entradas, mermas y conteos.'),

    h('h2', null, 'Compartido entre productos'),
    items.length
      ? h('div', { class: 'table' },
          h('div', { class: 'tr th cols-item' }, h('span', null, 'Inventario'), h('span', null, 'Hay'), h('span', null, 'Mínimo'), h('span')),
          items.map((item) =>
            h('div', { class: `tr cols-item ${item.low ? 'low' : ''}` },
              h('button', { class: 'cell-btn', type: 'button', onClick: () => editItem(item) },
                h('strong', null, item.name),
                h('small', null, item.product_count ? `Lo ${item.product_count === 1 ? 'usa' : 'usan'} ${plural(item.product_count, 'producto', 'productos')}` : 'Sin productos vinculados')),
              count(item, 'item'),
              h('span', { class: 'num' }, String(item.stock_min)),
              h('span', { class: 'row-actions' }, adjustButtons(item, 'item'), btn('Productos', () => linkProducts(item))))))
      : h('p', { class: 'muted' }, 'Sirve para lo que usan varios productos, como un vaso de medio litro: lo creas, dices cuántos hay y eliges qué productos lo usan. Al vender cualquiera de ellos se descuenta de aquí.'),

    products.length > 0 && [
      h('h2', null, 'Por producto'),
      h('div', { class: 'table' },
        h('div', { class: 'tr th cols-stock' }, h('span', null, 'Producto'), h('span', null, 'Hay'), h('span', null, 'Mínimo'), h('span')),
        products.map((product) =>
          h('div', { class: `tr cols-stock ${product.low ? 'low' : ''}` },
            h('span', { class: 'with-dot', style: { '--cat': product.category_color } }, h('strong', null, product.name), h('small', null, product.category_name)),
            count(product, 'product'),
            h('span', { class: 'num' }, String(product.stock_min)),
            h('span', { class: 'row-actions' }, adjustButtons(product, 'product'))))),
    ],
    products.length === 0 && h('p', { class: 'muted' }, 'Para contar un producto por pieza (un refresco, un agua embotellada), activa "Lleva inventario propio" al editarlo en Productos.'),

    // Solo tiene sentido avisar si ya se lleva inventario de algo.
    total > 0 && untracked.length > 0 && [
      h('h2', null, 'Sin inventario'),
      h('div', { class: 'card card-row' },
        h('p', null, `${untracked.length === 1 ? '1 producto no descuenta' : `${untracked.length} productos no descuentan`} de ningún inventario al venderse. Está bien para lo que no lleva vaso ni envase; revisa que no falte ninguno que sí lleve.`),
        btn('Ver cuáles', () => showUntracked(lists))),
    ]
  );
}

// ---------- Entradas, mermas y conteos (sirve para los dos tipos) ----------
const TEXT = {
  purchase: (name) => ({ title: `Entrada de ${name}`, hint: 'Piezas que llegaron.', done: 'Entrada registrada' }),
  waste: (name) => ({ title: `Merma de ${name}`, hint: 'Piezas que se perdieron, rompieron o caducaron.', done: 'Merma registrada' }),
  count: (name, stock) => ({ title: `Conteo de ${name}`, hint: `El sistema dice ${stock}. Escribe cuántas hay en realidad.`, done: 'Inventario corregido' }),
};

async function adjust(target, kind, type) {
  const text = TEXT[type](target.name, target.stock);
  const qty = await numpadDialog({ title: text.title, hint: text.hint, mode: 'int', initial: type === 'count' ? Math.max(0, target.stock) : null });
  if (qty === null || (type !== 'count' && qty === 0)) return;
  const lists = kind === 'item'
    ? await call('inventory.adjustItem', { itemId: target.id, type, qty })
    : await call('inventory.adjust', { productId: target.id, type, qty });
  toast(text.done);
  paint(lists);
}

// ---------- Movimientos ----------
// Lista, del mas nuevo al mas viejo, todo lo que cambio la cantidad de un
// inventario. Sirve para revisar un numero que no cuadra: se ve que venta
// (folio) desconto, cuanto, y cuanto quedo despues.
const signed = (n) => (n > 0 ? `+${n}` : amount(n));

function describe(row) {
  const before = row.after - row.delta;
  switch (row.reason) {
    case 'sale':
      // row.lines es la cuenta completa (solo viene en inventarios compartidos).
      return { title: `Venta, folio ${row.order_id}`, detail: row.lines ? `Cuenta: ${row.lines.map((line) => `${line.qty} ${line.name}`).join(', ')}` : '' };
    case 'cancel':
      return { title: `Venta cancelada, folio ${row.order_id}`, detail: 'Regresó al inventario lo que esa venta había descontado.' };
    case 'purchase':
      return { title: 'Entrada', detail: '' };
    case 'waste':
      return { title: 'Merma', detail: '' };
    default:
      return { title: 'Conteo', detail: `El sistema decía ${amount(before)} y se contaron ${row.after}.` };
  }
}

function todayText({ sold, purchase, waste, adjust }) {
  const parts = [];
  if (sold > 0) parts.push(`${sold} ${sold === 1 ? 'vendido' : 'vendidos'}`);
  if (sold < 0) parts.push(`${-sold} de regreso por ventas canceladas`);
  if (purchase) parts.push(`${purchase} de entrada`);
  if (waste) parts.push(`${waste} de merma`);
  if (adjust) parts.push(`${signed(adjust)} por conteo`);
  return parts.length ? `Hoy: ${parts.join(', ')}.` : 'Hoy no ha tenido movimientos.';
}

async function showMovements(target, kind) {
  const data = await call('inventory.movements', { kind, id: target.id });
  openModal((box, close) => {
    add(box,
      h('h2', null, `Movimientos de ${data.name}`),
      h('p', { class: 'modal-text' }, `Hay ${amount(data.stock)}. ${todayText(data.today)}`,
        data.pending > 0 && ` Además hay ${data.pending} en cuentas abiertas: se descuentan hasta que se cobren.`),
      data.rows.length
        ? h('div', { class: 'table hist' },
            h('div', { class: 'tr th cols-hist' }, h('span', null, 'Cuándo'), h('span', null, 'Movimiento'), h('span', null, 'Cambio'), h('span', null, 'Quedaron')),
            data.rows.map((row) => {
              const { title, detail } = describe(row);
              return h('div', { class: 'tr cols-hist' },
                h('span', { class: 'muted' }, dayAndClock(row.created_at)),
                h('span', null, h('strong', null, title), detail && h('small', null, detail)),
                h('span', { class: 'num' }, signed(row.delta)),
                h('span', { class: `num ${row.after <= 0 ? 'bad' : ''}` }, amount(row.after)));
            }))
        : h('p', { class: 'muted' }, 'Todavía no tiene movimientos: nadie le ha registrado entradas, mermas, conteos ni ventas.'),
      h('div', { class: 'modal-actions' },
        data.more && h('span', { class: 'muted' }, `Se muestran los últimos ${data.rows.length} movimientos.`),
        h('span', { class: 'spacer' }),
        btn('Cerrar', close, 'btn-primary'))
    );
  }, { size: 'lg' });
}

// ---------- Productos sin inventario ----------
// Lista los productos que se venden sin descontar de nada y deja vincular
// cualquiera ahi mismo. Un producto que usa vaso y no esta vinculado no falla
// ni avisa: simplemente el vaso nunca baja. Aqui es donde se nota.
function showUntracked(lists) {
  let current = lists;
  openModal((box, close) => {
    const body = h('div', { class: 'multi' });
    const counter = h('span', { class: 'muted' });

    const link = async (product) => {
      if (!current.items.length) {
        toast('Primero crea un inventario compartido.');
        return;
      }
      const chosen = await multiSelectDialog({
        title: `¿De qué descuenta ${product.name}?`,
        hint: 'Cada venta de este producto descuenta 1 de cada inventario marcado.',
        groups: [{ label: 'Inventarios compartidos', options: current.items.map((item) => ({ value: item.id, label: item.name })) }],
        selected: [],
      });
      if (!chosen || !chosen.length) return;
      await call('inventory.setProductItems', { productId: product.id, itemIds: chosen });
      current = await call('inventory.list');
      paint(current); // la pantalla de atras tambien cambia
      toast(`${product.name} ya descuenta de inventario`);
      if (current.untracked.length) render();
      else close();
    };

    function render() {
      const groups = new Map(); // categoria -> sus productos
      for (const product of current.untracked) {
        if (!groups.has(product.category_name)) groups.set(product.category_name, []);
        groups.get(product.category_name).push(product);
      }
      fill(body,
        [...groups].map(([category, list]) => [
          h('div', { class: 'multi-head' }, h('strong', null, category)),
          h('div', { class: 'choices', style: { '--cols': '3' } },
            ordered(list).map((product) =>
              h('button', { class: 'choice has-color', type: 'button', style: { '--cat': product.category_color }, onClick: safe(() => link(product)) }, product.name))),
        ]));
      counter.textContent = plural(current.untracked.length, 'producto', 'productos');
    }

    add(box,
      h('h2', null, 'Productos que no descuentan de ningún inventario'),
      h('p', { class: 'modal-text' }, 'Si alguno lleva vaso, tapa o envase, tócalo para elegir de qué inventario descuenta. Los que no llevan nada se quedan así.'),
      body,
      h('div', { class: 'modal-actions' }, counter, h('span', { class: 'spacer' }), btn('Cerrar', close, 'btn-primary'))
    );
    render();
  }, { size: 'lg' });
}

// ---------- Inventario compartido ----------
// Alta guiada: nombre, cuantos hay y que productos lo usan. Cada paso se
// puede saltar; el inventario queda creado desde el primero.
async function createItem() {
  const name = await textDialog({ title: 'Nombre del inventario', placeholder: 'Vaso 1/2 litro', maxLength: 40 });
  if (!name) return;
  let lists = await call('inventory.saveItem', { name, stockMin: 0 });
  paint(lists);
  // El recien creado es el de id mas alto.
  const item = lists.items.reduce((newest, i) => (i.id > newest.id ? i : newest));

  const count = await numpadDialog({ title: `¿Cuántos hay de ${item.name}?`, hint: 'Cuenta lo que tienes ahora. Lo puedes corregir después con "Contar".', mode: 'int', okText: 'Continuar' });
  if (count) {
    lists = await call('inventory.adjustItem', { itemId: item.id, type: 'count', qty: count });
    paint(lists);
  }
  await linkProducts(item);
}

async function editItem(item) {
  const result = await formDialog({
    title: 'Editar inventario',
    fields: [
      { key: 'name', label: 'Nombre', type: 'text', maxLength: 40 },
      { key: 'stockMin', label: 'Avisar cuando queden', type: 'int' },
    ],
    values: { name: item.name, stockMin: item.stock_min },
    extra: [{ label: 'Eliminar', action: 'remove', variant: 'btn-danger' }],
  });
  if (!result) return;
  if (result.action === 'remove') {
    const ok = await confirmDialog({
      title: `¿Eliminar el inventario ${item.name}?`,
      message: 'Sus productos se siguen vendiendo, pero ya no descuentan de ningún inventario.',
      okText: 'Eliminar',
      danger: true,
    });
    if (!ok) return;
    paint(await call('inventory.removeItem', { id: item.id }));
    toast('Inventario eliminado');
  } else {
    paint(await call('inventory.saveItem', { id: item.id, ...result.values }));
    toast('Inventario guardado');
  }
}

// Elegir, de todo el menu, que productos descuentan de este inventario.
async function linkProducts(item) {
  const [categories, products, current] = await Promise.all([
    call('catalog.listCategories'),
    call('catalog.listProducts'),
    call('inventory.itemProducts', { itemId: item.id }),
  ]);
  if (!products.length) {
    toast('Todavía no hay productos en el menú.');
    return;
  }
  const chosen = await multiSelectDialog({
    title: `¿Qué productos usan ${item.name}?`,
    hint: 'Cada venta de un producto marcado descuenta 1 de este inventario.',
    groups: categories.map((category) => ({
      label: category.name,
      color: category.color,
      options: ordered(products.filter((p) => p.category_id === category.id)).map((p) => ({ value: p.id, label: p.name })),
    })),
    selected: current,
  });
  if (!chosen) return;
  paint(await call('inventory.setItemProducts', { itemId: item.id, productIds: chosen }));
  toast(chosen.length ? `${item.name}: ${plural(chosen.length, 'producto vinculado', 'productos vinculados')}` : `${item.name} quedó sin productos`);
}
