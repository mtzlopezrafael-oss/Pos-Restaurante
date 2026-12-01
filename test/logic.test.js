// Pruebas de la logica de negocio con una base de datos en memoria.
// Se corren con: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/main/db');
const { createServices } = require('../src/main/services');
const { EscPos, encode } = require('../src/main/printer/escpos');
const ticket = require('../src/main/printer/ticket');

// Cada prueba arranca con una base nueva (con el menu de ejemplo).
function setup() {
  const db = openDatabase(':memory:');
  const services = createServices(db);
  const products = services.catalog.listProducts();
  const find = (name) => products.find((p) => p.name === name);
  return { db, ...services, find };
}

const today = () => {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

test('no se puede cobrar con la caja cerrada', () => {
  const { orders, find } = setup();
  assert.throws(
    () => orders.pay({ items: [{ productId: find('Taco').id, qty: 1 }], method: 'cash', cashReceived: 5000 }),
    /caja está cerrada/
  );
});

test('venta en efectivo: total, cambio e inventario', () => {
  const { orders, cash, find, catalog } = setup();
  cash.open({ openingCash: 50000 });
  const refresco = find('Refresco 600 ml'); // $25.00, lleva inventario, stock 24
  const order = orders.pay({
    label: 'Mesa 1',
    items: [
      { productId: find('Taco').id, qty: 3 }, // 3 x $20.00
      { productId: refresco.id, qty: 2, note: 'sin hielo' }, // 2 x $25.00
    ],
    method: 'cash',
    cashReceived: 20000,
  });
  assert.equal(order.status, 'paid');
  assert.equal(order.total, 11000);
  assert.equal(order.change_given, 9000);
  assert.equal(order.items[1].note, 'sin hielo');
  assert.equal(catalog.listProducts().find((p) => p.id === refresco.id).stock, 22);
});

test('el precio sale de la base de datos, no de lo que mande la pantalla', () => {
  const { orders, cash, find } = setup();
  cash.open({ openingCash: 0 });
  const order = orders.pay({
    items: [{ productId: find('Taco').id, qty: 1, price: 1, name: 'Gratis' }],
    method: 'card',
  });
  assert.equal(order.total, 2000);
  assert.equal(order.items[0].name, 'Taco');
});

test('efectivo insuficiente no deja la venta a medias', () => {
  const { orders, cash, find, db } = setup();
  cash.open({ openingCash: 0 });
  assert.throws(
    () => orders.pay({ items: [{ productId: find('Flan').id, qty: 1 }], method: 'cash', cashReceived: 1000 }),
    /no cubre el total/
  );
  // La transaccion se deshizo completa: no quedo ninguna cuenta.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('cuenta abierta: guardar, modificar y cobrar despues', () => {
  const { orders, cash, find } = setup();
  assert.throws(() => orders.save({ label: '', items: [{ productId: find('Sope').id, qty: 1 }] }), /nombre/);

  const saved = orders.save({ label: 'Mesa 4', items: [{ productId: find('Sope').id, qty: 2 }] });
  assert.equal(saved.status, 'open');
  assert.equal(orders.listOpen().length, 1);
  assert.equal(orders.listOpen()[0].item_count, 2);

  cash.open({ openingCash: 0 });
  const paid = orders.pay({
    id: saved.id,
    label: 'Mesa 4',
    items: [
      { productId: find('Sope').id, qty: 2 },
      { productId: find('Agua fresca').id, qty: 1 },
    ],
    method: 'transfer',
  });
  assert.equal(paid.id, saved.id);
  assert.equal(paid.total, 2 * 2800 + 2000);
  assert.equal(orders.listOpen().length, 0);
  assert.throws(() => orders.save({ id: saved.id, label: 'Mesa 4', items: paid.items }), /cobrada o cancelada/);
});

test('cancelar una venta cobrada regresa el inventario y la saca del corte', () => {
  const { orders, cash, find, catalog } = setup();
  cash.open({ openingCash: 10000 });
  const agua = find('Agua embotellada');
  const order = orders.pay({ items: [{ productId: agua.id, qty: 5 }], method: 'cash', cashReceived: 10000 });
  assert.equal(cash.current().expectedCash, 10000 + 7500);

  orders.cancel(order.id);
  assert.equal(catalog.listProducts().find((p) => p.id === agua.id).stock, agua.stock);
  assert.equal(cash.current().expectedCash, 10000);
  assert.equal(cash.current().cancelledCount, 1);
  assert.throws(() => orders.cancel(order.id), /ya estaba cancelada/);
});

test('corte de caja: esperado = fondo + efectivo + entradas - salidas', () => {
  const { orders, cash, find } = setup();
  cash.open({ openingCash: 50000 });
  assert.throws(() => cash.open({ openingCash: 0 }), /ya está abierta/);

  orders.pay({ items: [{ productId: find('Enchiladas').id, qty: 2 }], method: 'cash', cashReceived: 20000 }); // 17000
  orders.pay({ items: [{ productId: find('Flan').id, qty: 1 }], method: 'card' }); // 3000, no entra al cajon
  cash.addMovement({ type: 'out', amount: 12000, reason: 'Tortillas' });
  cash.addMovement({ type: 'in', amount: 5000, reason: 'Cambio' });

  const before = cash.current();
  assert.equal(before.sales.cash, 17000);
  assert.equal(before.sales.card, 3000);
  assert.equal(before.salesTotal, 20000);
  assert.equal(before.expectedCash, 50000 + 17000 + 5000 - 12000);

  const closed = cash.close({ countedCash: 59500 });
  assert.equal(closed.session.expected_cash, 60000);
  assert.equal(closed.session.counted_cash, 59500);
  assert.equal(cash.current(), null);
  assert.equal(cash.history().length, 1);
});

test('inventario: entrada, merma y conteo', () => {
  const { inventory, find } = setup();
  const refresco = find('Refresco 600 ml');
  const stockOf = () => inventory.list().products.find((p) => p.id === refresco.id).stock;
  inventory.adjust({ productId: refresco.id, type: 'purchase', qty: 12 });
  assert.equal(stockOf(), 36);
  inventory.adjust({ productId: refresco.id, type: 'waste', qty: 1 });
  assert.equal(stockOf(), 35);
  inventory.adjust({ productId: refresco.id, type: 'count', qty: 4 });
  assert.equal(stockOf(), 4);
  assert.equal(inventory.list().products[0].id, refresco.id); // stock bajo aparece primero
  assert.equal(inventory.movements({ kind: 'product', id: refresco.id }).rows.length, 3);
  assert.throws(() => inventory.adjust({ productId: find('Taco').id, type: 'purchase', qty: 1 }), /no lleva inventario/);
});

test('inventario compartido: varios productos descuentan del mismo', () => {
  const { inventory, orders, cash, catalog, find, db } = setup();
  const stock = (name) => inventory.list().items.find((i) => i.name === name).stock;
  const shared = (name) => catalog.listProducts().find((p) => p.name === name);

  inventory.saveItem({ name: 'Vaso 1/2 litro', stockMin: 10 });
  inventory.saveItem({ name: 'Tapa', stockMin: 0 });
  const [vaso, tapa] = ['Vaso 1/2 litro', 'Tapa'].map((name) => inventory.list().items.find((i) => i.name === name));
  inventory.adjustItem({ itemId: vaso.id, type: 'purchase', qty: 50 });
  inventory.adjustItem({ itemId: tapa.id, type: 'purchase', qty: 20 });

  // Dos "sabores" usan el mismo vaso; uno ademas lleva tapa.
  const fresca = find('Agua fresca');
  const cafe = find('Café de olla');
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id, cafe.id] });
  inventory.setProductItems({ productId: cafe.id, itemIds: [vaso.id, tapa.id] });
  assert.equal(inventory.list().items.find((i) => i.id === vaso.id).product_count, 2);
  assert.deepEqual(inventory.productItems({ productId: cafe.id }).sort(), [vaso.id, tapa.id].sort());
  assert.equal(shared('Agua fresca').shared_stock, 50);
  assert.equal(shared('Café de olla').shared_stock, 20); // manda el que menos alcanza: la tapa
  assert.equal(shared('Café de olla').shared_names, 'Vaso 1/2 litro, Tapa');
  assert.equal(shared('Taco').shared_stock, null);

  cash.open({ openingCash: 0 });
  const order = orders.pay({
    items: [{ productId: fresca.id, qty: 3 }, { productId: cafe.id, qty: 2 }, { productId: find('Taco').id, qty: 1 }],
    method: 'card',
  });
  assert.equal(stock('Vaso 1/2 litro'), 45); // 3 + 2 vasos
  assert.equal(stock('Tapa'), 18); // solo el cafe lleva tapa

  orders.cancel(order.id); // cancelar regresa lo descontado
  assert.equal(stock('Vaso 1/2 litro'), 50);
  assert.equal(stock('Tapa'), 20);

  // Merma, conteo y desvincular.
  inventory.adjustItem({ itemId: vaso.id, type: 'waste', qty: 5 });
  inventory.adjustItem({ itemId: vaso.id, type: 'count', qty: 8 });
  assert.equal(stock('Vaso 1/2 litro'), 8);
  assert.equal(inventory.list().items[0].name, 'Vaso 1/2 litro'); // bajo su minimo: aparece primero
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id] });
  assert.deepEqual(inventory.itemProducts({ itemId: vaso.id }), [fresca.id]);

  // Un producto eliminado deja de contar como vinculado y su vinculo se limpia al guardar.
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id, cafe.id] });
  catalog.removeProduct(cafe.id);
  assert.deepEqual(inventory.itemProducts({ itemId: vaso.id }), [fresca.id]);
  assert.equal(inventory.list().items.find((i) => i.id === vaso.id).product_count, 1);
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id] });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM product_stock_items WHERE item_id = ?').get(vaso.id).n, 1);

  // Eliminar el inventario: sus productos siguen vendiendose y ya no descuentan.
  inventory.removeItem({ id: vaso.id });
  assert.equal(shared('Agua fresca').shared_stock, null);
  orders.pay({ items: [{ productId: fresca.id, qty: 1 }], method: 'card' });
  assert.equal(db.prepare('SELECT stock FROM stock_items WHERE id = ?').get(vaso.id).stock, 8);
  assert.throws(() => inventory.adjustItem({ itemId: vaso.id, type: 'purchase', qty: 1 }), /ya no existe/);
  assert.throws(() => inventory.saveItem({ name: '   ' }), /Falta/);
});

test('historial de movimientos: explica como se llego a la cantidad', () => {
  const { inventory, orders, cash, find } = setup();
  cash.open({ openingCash: 0 });
  inventory.saveItem({ name: 'Vaso', stockMin: 0 });
  const vaso = inventory.list().items[0];
  const fresca = find('Agua fresca');
  const cafe = find('Café de olla');
  const refresco = find('Refresco 600 ml'); // inventario propio, empieza en 24
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id, cafe.id] });

  inventory.adjustItem({ itemId: vaso.id, type: 'purchase', qty: 50 }); // 50
  const first = orders.pay({ // 3 aguas + 2 cafes = 5 vasos; el taco y el refresco no usan vaso -> 45
    items: [{ productId: fresca.id, qty: 3 }, { productId: find('Taco').id, qty: 1 }, { productId: cafe.id, qty: 2 }, { productId: refresco.id, qty: 4 }],
    method: 'card',
  });
  inventory.adjustItem({ itemId: vaso.id, type: 'waste', qty: 2 }); // 43
  const second = orders.pay({ items: [{ productId: fresca.id, qty: 1 }], method: 'card' }); // 42
  orders.cancel(second.id); // 43
  inventory.adjustItem({ itemId: vaso.id, type: 'count', qty: 40 }); // 40

  const history = inventory.movements({ kind: 'item', id: vaso.id });
  assert.equal(history.name, 'Vaso');
  assert.equal(history.stock, 40);
  // Del mas nuevo al mas viejo; una venta es un solo renglon aunque use varios vasos.
  assert.deepEqual(
    history.rows.map((row) => [row.reason, row.delta, row.after]),
    [['adjust', -3, 40], ['cancel', 1, 43], ['sale', -1, 42], ['waste', -2, 43], ['sale', -5, 45], ['purchase', 50, 50]]
  );
  // La venta dice su folio y la cuenta completa. No senala cuales productos
  // usaron el vaso: la bitacora no lo guarda y deducirlo puede mentir.
  const sale = history.rows[4];
  assert.equal(sale.order_id, first.id);
  assert.deepEqual(sale.lines, [
    { name: 'Agua fresca', qty: 3 }, { name: 'Taco', qty: 1 }, { name: 'Café de olla', qty: 2 }, { name: 'Refresco 600 ml', qty: 4 },
  ]);
  assert.deepEqual(history.today, { sold: 5, purchase: 50, waste: 2, adjust: -3 });
  assert.equal(history.more, false);

  // Cambiar los vinculos despues no cambia lo que el historial dice de esa venta.
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id] });
  assert.deepEqual(inventory.movements({ kind: 'item', id: vaso.id }).rows[4].lines, sale.lines);
  inventory.setItemProducts({ itemId: vaso.id, productIds: [find('Taco').id] });
  assert.deepEqual(inventory.movements({ kind: 'item', id: vaso.id }).rows[4].lines, sale.lines);
  inventory.setItemProducts({ itemId: vaso.id, productIds: [fresca.id] });

  // Inventario propio de un producto.
  const own = inventory.movements({ kind: 'product', id: refresco.id });
  assert.deepEqual(own.rows.map((row) => [row.reason, row.delta, row.after]), [['sale', -4, 20]]);
  assert.equal(own.today.sold, 4);

  // Una cuenta abierta todavia no descuenta: se avisa aparte y baja al cobrarla.
  const mesa = orders.save({ label: 'Mesa 1', items: [{ productId: fresca.id, qty: 2 }, { productId: refresco.id, qty: 1 }] });
  assert.equal(inventory.movements({ kind: 'item', id: vaso.id }).pending, 2);
  assert.equal(inventory.movements({ kind: 'product', id: refresco.id }).pending, 1);
  assert.equal(inventory.list().items[0].stock, 40);
  orders.pay({ id: mesa.id, label: 'Mesa 1', items: [{ productId: fresca.id, qty: 2 }, { productId: refresco.id, qty: 1 }], method: 'card' });
  const paid = inventory.movements({ kind: 'item', id: vaso.id });
  assert.equal(paid.pending, 0);
  assert.equal(paid.stock, 38);
  assert.deepEqual([paid.rows[0].reason, paid.rows[0].delta, paid.rows[0].after], ['sale', -2, 38]);

  // Consultar el historial no cambia nada.
  assert.equal(inventory.list().items[0].stock, 38);
  assert.throws(() => inventory.movements({ kind: 'item', id: 999 }), /ya no existe/);
});

test('productos que no descuentan de ningun inventario', () => {
  const { inventory, catalog, find } = setup();
  const names = () => inventory.list().untracked.map((p) => p.name);
  // Del menu de ejemplo solo los dos refrescos llevan inventario (propio).
  assert.equal(names().length, 12);
  assert.ok(names().includes('Agua fresca'));
  assert.ok(!names().includes('Refresco 600 ml'));

  inventory.saveItem({ name: 'Vaso', stockMin: 0 });
  const vaso = inventory.list().items[0];
  inventory.setProductItems({ productId: find('Agua fresca').id, itemIds: [vaso.id] });
  assert.ok(!names().includes('Agua fresca')); // vinculado: ya descuenta
  assert.equal(inventory.list().untracked.find((p) => p.name === 'Taco').category_name, 'Antojitos');

  catalog.removeProduct(find('Taco').id);
  assert.ok(!names().includes('Taco')); // eliminado: ya no se vende
  inventory.removeItem({ id: vaso.id });
  assert.ok(names().includes('Agua fresca')); // sin el inventario, vuelve a no descontar
});

test('un cobro repetido regresa la misma venta en vez de crear otra', async () => {
  const { createOnce } = require('../src/main/once');
  const { orders, cash, find, catalog } = setup();
  cash.open({ openingCash: 0 });
  const refresco = find('Refresco 600 ml'); // empieza en 24
  const stock = () => catalog.listProducts().find((p) => p.id === refresco.id).stock;
  const once = createOnce();
  const payload = { requestId: 'cuenta-1', items: [{ productId: refresco.id, qty: 2 }], method: 'card' };
  const print = (p) => JSON.stringify([p.id || null, p.items, p.method, p.cashReceived]);
  const pay = (p) => once(p.requestId, print(p), async () => ({ order: orders.pay(p) }));

  // Dos llamadas a la vez y una tercera despues: una sola venta.
  const [a, b] = await Promise.all([pay(payload), pay(payload)]);
  const c = await pay(payload);
  assert.equal(a.order.id, b.order.id);
  assert.equal(a.order.id, c.order.id);
  assert.equal(stock(), 22);
  assert.equal(orders.listSession().length, 1);

  // Otra cuenta (otra clave) con lo mismo si es otra venta.
  const other = await pay({ ...payload, requestId: 'cuenta-2' });
  assert.notEqual(other.order.id, a.order.id);
  assert.equal(stock(), 20);

  // Misma clave con otro contenido no se confunde con la anterior.
  const changed = await pay({ ...payload, items: [{ productId: refresco.id, qty: 1 }] });
  assert.notEqual(changed.order.id, a.order.id);
  assert.equal(stock(), 19);

  // Un intento que falla no se recuerda: al corregirlo, se cobra.
  const cashPay = { requestId: 'cuenta-3', items: [{ productId: refresco.id, qty: 1 }], method: 'cash', cashReceived: 100 };
  await assert.rejects(() => pay(cashPay), /no cubre/);
  assert.equal(stock(), 19);
  const fixed = await pay({ ...cashPay, cashReceived: 5000 });
  assert.equal(fixed.order.status, 'paid');
  assert.equal(stock(), 18);

  // Sin clave todo sigue como antes: cada llamada es una venta.
  await pay({ items: [{ productId: refresco.id, qty: 1 }], method: 'card' });
  await pay({ items: [{ productId: refresco.id, qty: 1 }], method: 'card' });
  assert.equal(stock(), 16);
});

test('reporte de ventas del dia', () => {
  const { orders, cash, reports, find } = setup();
  cash.open({ openingCash: 0 });
  orders.pay({ items: [{ productId: find('Taco').id, qty: 4 }], method: 'cash', cashReceived: 8000 });
  orders.pay({ items: [{ productId: find('Taco').id, qty: 1 }, { productId: find('Flan').id, qty: 1 }], method: 'card' });
  const report = reports.sales({ from: today(), to: today() });
  assert.equal(report.count, 2);
  assert.equal(report.total, 8000 + 5000);
  assert.equal(report.average, 6500);
  assert.equal(report.byDay.length, 1);
  assert.deepEqual(report.topProducts[0], { name: 'Taco', qty: 5, total: 10000 });
  assert.throws(() => reports.sales({ from: 'ayer', to: today() }), /rango/);
});

test('catalogo y ajustes validan lo que reciben', () => {
  const { catalog, settings } = setup();
  const category = catalog.saveCategory({ name: 'Desayunos', color: '#18794E' });
  assert.throws(() => catalog.saveProduct({ categoryId: category.id, name: '  ', price: 100 }), /Falta/);
  assert.throws(() => catalog.saveProduct({ categoryId: category.id, name: 'Huevos', price: 45.5 }), /precio/i);
  const product = catalog.saveProduct({ categoryId: category.id, name: 'Huevos al gusto', price: 6500 });
  assert.throws(() => catalog.removeCategory(category.id), /tiene productos/);
  catalog.removeProduct(product.id);
  catalog.removeCategory(category.id);

  assert.equal(settings.get().printerMode, 'file');
  assert.throws(() => settings.set({ printerMode: 'bluetooth' }), /no es válido/);
  assert.equal(settings.set({ businessName: 'Fonda Lupita', tableCount: 12 }).tableCount, '12');
  assert.equal(settings.get().screenMargin, '0');
  assert.equal(settings.set({ screenMargin: '48' }).screenMargin, '48');
  assert.throws(() => settings.set({ screenMargin: '500' }), /no es válido/);
});

test('ESC/POS: acentos en CP850, cajon y corte', () => {
  assert.deepEqual([...encode('ñandú ¿Ñ?', 'cp850')], [0xa4, 0x61, 0x6e, 0x64, 0xa3, 0x20, 0xa8, 0xa5, 0x3f]);
  assert.equal(encode('Café ñ', 'ascii').toString('latin1'), 'Cafe n');

  const { bytes, plain } = new EscPos({ columns: 32 }).pair('2 x Taco', '$40.00').kickDrawer().cut().build();
  assert.equal(plain, '2 x Taco                  $40.00\n');
  assert.ok(bytes.includes(Buffer.from([0x1b, 0x70, 0, 25, 250]))); // pulso del cajon
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x56, 66, 0]))); // corte
});

test('juntar parecidos: agrupa por palabra compartida y ordena por tamaño', async () => {
  // similar.js es un modulo del renderer (ES module); se carga con import().
  const { arrangeBySimilarity, analyze } = await import('../src/renderer/js/similar.js');
  const names = [
    'Yoghurt natural ch', 'Licuado de fresa', 'Especial yoghurt gde', 'Agua de fresa',
    'Yoghurt especial med', 'Fresas con crema', 'Yoghurt natural gde', 'Agua de horchata',
    'Yoghurt especial ch', 'Licuado de plátano', 'Yoghurt natural med', 'Café',
  ];
  const result = arrangeBySimilarity(names.map((name) => ({ name }))).map((p) => p.name);
  assert.deepEqual(result, [
    'Agua de fresa', 'Agua de horchata',
    'Café',
    'Fresas con crema',
    'Licuado de fresa', 'Licuado de plátano',
    'Yoghurt especial ch', 'Yoghurt especial med', 'Especial yoghurt gde',
    'Yoghurt natural ch', 'Yoghurt natural med', 'Yoghurt natural gde',
  ]);

  // No pierde ni duplica productos, y con uno solo o ninguno no truena.
  assert.equal(new Set(result).size, names.length);
  assert.deepEqual(arrangeBySimilarity([]), []);
  assert.deepEqual(arrangeBySimilarity([{ name: 'Flan' }]), [{ name: 'Flan' }]);

  // Tamaños con numero: medio litro (500) < 600 ml < 1 lt < 1.5 lt.
  const aguas = arrangeBySimilarity(['Agua 1.5 lt', 'Agua 1 lt', 'Agua 600ml', 'Agua 1/2 lt'].map((name) => ({ name })));
  assert.deepEqual(aguas.map((p) => p.name), ['Agua 1/2 lt', 'Agua 600ml', 'Agua 1 lt', 'Agua 1.5 lt']);
  assert.deepEqual(analyze('Fresas con Crema GDE').words, ['fresa', 'crema']);
});

test('lanzador: elige la actualizacion solo si es mas nueva, esta intacta y no ha fallado', () => {
  // original-fs: el fs de Electron trata cualquier *.asar como carpeta y aqui
  // se escriben archivos .asar de mentira.
  const fs = require('original-fs');
  const os = require('os');
  const path = require('path');
  const u = require('../src/main/update-state');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-updates-'));
  const put = (version, content = `codigo ${version}`) => {
    fs.writeFileSync(path.join(dir, `code-${version}.asar`), content);
    const state = u.readState(dir);
    state.current = { version, file: `code-${version}.asar`, sha256: u.hashOf(Buffer.from(content)) };
    u.writeState(dir, state);
  };

  assert.equal(u.newer('0.1.10', '0.1.9'), true); // se compara por numero, no por texto
  assert.equal(u.newer('0.1.3', '0.1.3'), false);
  assert.equal(u.chooseUpdate(dir, '0.1.3'), null); // sin descargas: version instalada

  put('0.1.4');
  assert.equal(u.chooseUpdate(dir, '0.1.3').version, '0.1.4');
  assert.equal(u.readState(dir).boot.attempts, 1);
  u.confirmBoot(dir, '0.1.4'); // la pantalla cargo: arranque bueno
  assert.equal(u.readState(dir).boot, null);
  assert.equal(u.readState(dir).good.version, '0.1.4'); // queda como respaldo
  assert.equal(u.chooseUpdate(dir, '0.1.4'), null); // no es mas nueva que la instalada
  assert.equal(u.chooseUpdate(dir, '0.2.0'), null);

  // Dos arranques sin confirmar de la 0.1.5: al tercero se descarta, queda
  // marcada y se regresa a la ultima que funciono (0.1.4), no a la instalada.
  put('0.1.5');
  assert.equal(u.chooseUpdate(dir, '0.1.3').version, '0.1.5');
  assert.equal(u.chooseUpdate(dir, '0.1.3').version, '0.1.5');
  assert.equal(u.chooseUpdate(dir, '0.1.3').version, '0.1.4');
  assert.deepEqual(u.readState(dir).failed, ['0.1.5']);
  u.confirmBoot(dir, '0.1.4');
  assert.equal(u.chooseUpdate(dir, '0.1.3').version, '0.1.4'); // la 0.1.5 no se vuelve a intentar
  u.confirmBoot(dir, '0.1.4');

  // Archivo alterado despues de descargarlo: se ignora y queda la instalada.
  fs.writeFileSync(path.join(dir, 'code-0.1.4.asar'), 'otra cosa');
  assert.equal(u.chooseUpdate(dir, '0.1.3'), null);

  // Campos que agregue una version futura no se pierden al reescribir.
  u.writeState(dir, { ...u.readState(dir), futuro: 1 });
  u.markFailed(dir, '0.0.1');
  assert.equal(u.readState(dir).futuro, 1);

  // Nombres raros en state.json no se usan como ruta.
  u.writeState(dir, { current: { version: '9.9.9', file: '../../algo.asar', sha256: 'x' }, failed: [] });
  assert.equal(u.chooseUpdate(dir, '0.1.3'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('respaldos: se conservan los mas recientes por fecha, no por nombre', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { pruneBackups } = require('../src/main/backups');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-backups-'));
  // "0.1.10" es mas nueva que "0.1.9", aunque como texto ordene antes.
  const names = ['antes-de-0.1.8-a.db', 'antes-de-0.1.9-b.db', 'antes-de-0.1.10-c.db', 'antes-de-0.1.11-d.db', 'pos-2026-otro.db'];
  names.forEach((name, index) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'x');
    const time = new Date(Date.UTC(2026, 0, 1 + index));
    fs.utimesSync(file, time, time);
  });
  pruneBackups(dir, 'antes-de-', 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['antes-de-0.1.10-c.db', 'antes-de-0.1.11-d.db', 'pos-2026-otro.db']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('una version retirada despues de descargada ya no se instala', () => {
  const fs = require('original-fs');
  const os = require('os');
  const path = require('path');
  const u = require('../src/main/update-state');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-updates-'));
  const put = (version) => {
    const content = `codigo ${version}`;
    fs.writeFileSync(path.join(dir, `code-${version}.asar`), content);
    const state = u.readState(dir);
    state.current = { version, file: `code-${version}.asar`, sha256: u.hashOf(Buffer.from(content)) };
    u.writeState(dir, state);
  };

  // Sin nada pendiente no hay nada que descartar.
  assert.equal(u.dropPending(dir, '0.1.7'), null);

  // Corre la 0.1.7 (por actualizacion, ya confirmada) y la 0.1.8 espera el reinicio.
  put('0.1.7');
  u.chooseUpdate(dir, '0.1.3');
  u.confirmBoot(dir, '0.1.7');
  put('0.1.8');
  assert.equal(u.dropPending(dir, '0.1.8'), null); // si ya es la que corre, no es pendiente
  assert.equal(u.dropPending(dir, '0.1.7'), '0.1.8'); // se retiro: fuera
  assert.equal(fs.existsSync(path.join(dir, 'code-0.1.8.asar')), false);
  assert.equal(u.readState(dir).current.version, '0.1.7');
  assert.equal(u.chooseUpdate(dir, '0.1.3').version, '0.1.7'); // al reiniciar sigue en la 0.1.7
  u.confirmBoot(dir, '0.1.7');
  assert.equal(u.dropPending(dir, '0.1.7'), null); // repetirlo no hace nada

  // Corre el codigo instalado (0.1.3) y la unica descarga se retira: queda el instalado.
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-updates-'));
  fs.writeFileSync(path.join(clean, 'code-0.1.8.asar'), 'codigo 0.1.8');
  u.writeState(clean, { current: { version: '0.1.8', file: 'code-0.1.8.asar', sha256: u.hashOf(Buffer.from('codigo 0.1.8')) }, failed: [] });
  assert.equal(u.dropPending(clean, '0.1.3'), '0.1.8');
  assert.equal(u.chooseUpdate(clean, '0.1.3'), null);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(clean, { recursive: true, force: true });
});

test('respaldo previo a una version: sin copia no se migra', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Database = require('better-sqlite3');
  const { backupBeforeVersion } = require('../src/main/backups');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-data-'));
  const rawDb = new Database(path.join(dataDir, 'pos.db'));
  rawDb.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('dato')");
  const marker = () => fs.readFileSync(path.join(dataDir, 'last-version.txt'), 'utf8');
  const copies = () => fs.readdirSync(path.join(dataDir, 'backups'));
  fs.writeFileSync(path.join(dataDir, 'last-version.txt'), '0.1.8');

  // Caso normal: copia hecha, revisada, y marcador actualizado.
  let result = backupBeforeVersion({ dataDir, version: '0.1.9', rawDb, pendingMigrations: 1 });
  assert.deepEqual(result, { previous: '0.1.8', warning: null });
  assert.equal(marker(), '0.1.9');
  assert.equal(copies().length, 1);
  const copy = new Database(path.join(dataDir, 'backups', copies()[0]), { readonly: true });
  assert.equal(copy.prepare('SELECT x FROM t').get().x, 'dato'); // la copia abre y trae los datos
  copy.close();

  // Misma version otra vez: no hace nada.
  assert.deepEqual(backupBeforeVersion({ dataDir, version: '0.1.9', rawDb, pendingMigrations: 0 }), { previous: null, warning: null });
  assert.equal(copies().length, 1);

  // No se puede escribir la copia (aqui: "backups" es un archivo, no una carpeta).
  fs.rmSync(path.join(dataDir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'backups'), 'estorbo');
  const quiet = console.error;
  console.error = () => {}; // el error esperado no ensucia la salida de las pruebas
  try {
    // Con una migracion pendiente: se detiene y el marcador no cambia.
    assert.throws(() => backupBeforeVersion({ dataDir, version: '0.2.0', rawDb, pendingMigrations: 1 }), /copia de seguridad/);
    assert.equal(marker(), '0.1.9');
    // Sin migraciones: sigue, avisa, y como no escribe el marcador se reintenta despues.
    result = backupBeforeVersion({ dataDir, version: '0.2.0', rawDb, pendingMigrations: 0 });
    assert.equal(result.previous, '0.1.9');
    assert.match(result.warning, /copia de seguridad/);
    assert.equal(marker(), '0.1.9');
  } finally {
    console.error = quiet;
  }
  // Ya se puede escribir: el siguiente arranque saca la copia que faltaba.
  fs.rmSync(path.join(dataDir, 'backups'));
  assert.deepEqual(backupBeforeVersion({ dataDir, version: '0.2.0', rawDb, pendingMigrations: 0 }), { previous: '0.1.9', warning: null });
  assert.equal(marker(), '0.2.0');

  rawDb.close();

  // openDatabase: si el paso previo falla, la base queda exactamente como estaba.
  const fresh = path.join(dataDir, 'nueva.db');
  assert.throws(() => openDatabase(fresh, { beforeMigrate: (db, info) => { assert.equal(info.pendingMigrations, 2); throw new Error('sin copia'); } }), /sin copia/);
  const untouched = new Database(fresh);
  assert.equal(untouched.pragma('user_version', { simple: true }), 0);
  assert.equal(untouched.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n, 0);
  untouched.close();
  // Y una base ya al dia no tiene migraciones pendientes.
  openDatabase(fresh).close();
  openDatabase(fresh, { beforeMigrate: (db, info) => assert.equal(info.pendingMigrations, 0) }).close();

  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('ticket de venta completo', () => {
  const { orders, cash, settings, find } = setup();
  cash.open({ openingCash: 0 });
  const order = orders.pay({
    label: 'Mesa 2',
    items: [{ productId: find('Milanesa con papas').id, qty: 1 }, { productId: find('Café de olla').id, qty: 2 }],
    method: 'cash',
    cashReceived: 20000,
  });
  const { plain, bytes } = ticket.saleTicket(order, settings.get(), { openDrawer: true });
  for (const row of plain.split('\n')) assert.ok(row.length <= 32, `renglon de mas de 32: "${row}"`);
  assert.match(plain, /1 x Milanesa con papas +\$110\.00/);
  assert.match(plain, /Total +\$150\.00/);
  assert.match(plain, /Cambio +\$50\.00/);
  assert.ok(bytes.includes(Buffer.from([0x1b, 0x70, 0, 25, 250])));
  assert.equal(ticket.money(123456), '$1,234.56');
});
