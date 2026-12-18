// Administración financiera: handlers reales sobre SQLite real (todas las migraciones,
// 0050 incluida) y un bucket privado simulado. Importes ficticios y redondos; ningún
// dato bancario ni archivo real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { HttpError } from '../worker/app.js';
import { gestion } from '../worker/routes/gestion.js';
import { finanzas } from '../worker/routes/finanzas.js';
import { calendario, sumarMeses, interesMensual, nombreSeguro, verificarAdjuntoFactura, validarCalendario } from '../worker/gestion-financiera.js';
import { sqliteD1 } from './helpers/sqlite-d1.js';

const SOCIO = { role: 'velai', tenantId: null, email: 'uno@velai.test' };
const ctx = { waitUntil() {} };
const error = (status, code) => (e) => e.status === status && e.code === code;
const nuevo = () => crypto.randomUUID();
const bytesDe = (firma = '%PDF-1.7', size = 64) => { const b = new Uint8Array(size); b.set(new TextEncoder().encode(firma)); return b; };
// Mismo molde que adminRouter: el scope llega inyectado, los errores salen lanzados.
const INYECTADO = new WeakMap();
const app = new Hono();
app.use('*', async (c, next) => { c.set('scope', INYECTADO.get(c.req.raw)); c.set('config', {}); await next(); });
app.route('/', gestion);
app.route('/', finanzas);
app.notFound(() => { throw new HttpError(404, 'not_found'); });
app.onError((e) => { throw e; });

// Préstamo de ejemplo: 12.000 € a 12 meses al 12 % TIN (1 % mensual), cuota 1.066,19 €.
const PRESTAMO = { nombre: 'Préstamo ejemplo', principal: 1200000, apertura: 12000, cuota: 106619, tin_bp: 1200, tae_bp: 1268, meses: 12, reserva_cuotas: 3, primer_vencimiento: '2026-01-31',
  condiciones: [{ concepto: 'TIN', valor: '12,00 %', fuente: 'oferta vinculante' }] };

async function fixture(t, options = {}) {
  const DB = await sqliteD1(options); t.after(() => DB.close());
  await DB.exec('PRAGMA foreign_keys=ON;');
  await DB.exec("DELETE FROM fin_socios; INSERT INTO fin_socios (email,nombre) VALUES ('uno@velai.test','Uno'),('dos@velai.test','Dos');");
  if(await DB.prepare("SELECT name FROM sqlite_master WHERE name='g_terceros'").first()) await DB.exec("INSERT INTO g_terceros(id,nombre,created_by,created_at) VALUES ('qa-p1','Proveedor ejemplo','qa','2026-10-16'),('qa-p2','Proveedor corregido','qa','2026-10-16'),('qa-p3','Amazon','qa','2026-10-16'),('qa-p4','Proveedor QA','qa','2026-10-16');");
  const objects = new Map();
  const env = { DB, SOCIOS_EMAILS: 'uno@velai.test', FINANCE_DOCS: {
    async put(key, bytes, options) { objects.set(key, { bytes: new Uint8Array(bytes), contentType: options.httpMetadata.contentType }); },
    async get(key) { const r = objects.get(key); return r ? { body: r.bytes, httpMetadata: { contentType: r.contentType } } : null; },
    async delete(key) { objects.delete(key); },
  } };
  const call = async (path, method = 'GET', body, scope = SOCIO, headers = {}) => {
    const url = new URL(`https://admin.test/api/admin/${path}`);
    const init = { method, headers: { ...headers } };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const req = new Request(url, init);
    INYECTADO.set(req, scope);
    return app.fetch(req, env, ctx);
  };
  const api = async (...args) => (await call(...args)).json();
  const cuenta = (extra = {}) => api('gestion/cuentas', 'POST', { id: nuevo(), nombre: 'Cuenta operativa', moneda: 'EUR', saldo_inicial: 0, ...extra });
  const prestamo = (cuenta_id, extra = {}) => api('gestion/prestamos', 'POST', { id: nuevo(), cuenta_id, ...PRESTAMO, ...extra });
  const compra = (extra = {}) => api('gestion/compras', 'POST', { id: nuevo(), concepto: 'Equipo de ejemplo', negocio: 'coches', moneda: 'EUR', estimado: 50000, categoria: 'equipamiento', ...extra });
  const legado = () => api('finanzas/resumen');
  const movimientos = async () => (await DB.prepare('SELECT * FROM fin_movimientos ORDER BY created_at, rowid').all()).results;
  const contar = async (tabla, where = '1=1') => (await DB.prepare(`SELECT COUNT(*) AS n FROM ${tabla} WHERE ${where}`).first()).n;
  return { DB, env, objects, call, api, cuenta, prestamo, compra, legado, movimientos, contar };
}

test('cada ruta de gestión cierra a no-socios antes de tocar D1 o el bucket privado', async (t) => {
  const { env, api } = await fixture(t);
  const vigilado = { prepare() { assert.fail('no debe tocar D1'); }, batch() { assert.fail('no debe tocar D1'); } };
  const bucket = { get() { assert.fail('no debe tocar R2'); }, put() { assert.fail('no debe tocar R2'); } };
  const [DB, docs] = [env.DB, env.FINANCE_DOCS];
  env.DB = vigilado; env.FINANCE_DOCS = bucket;
  try {
    for (const scope of [{ ...SOCIO, email: 'intruso@velai.test' }, { ...SOCIO, role: 'cliente', tenantId: 'x' }]) {
      for (const route of gestion.routes) {
        const path = route.path.replace('/api/admin/', '').replace(':id', nuevo()).replace(':pagoId', nuevo());
        await assert.rejects(api(path, route.method, route.method === 'GET' ? undefined : {}, scope), error(403, 'not_authorized'), `${route.method} ${path}`);
      }
    }
  } finally { env.DB = DB; env.FINANCE_DOCS = docs; }
});

test('catálogos y entidades: alta idempotente, activar exige NIF, versión optimista y auditoría', async (t) => {
  const { api, contar, DB } = await fixture(t);
  const id = nuevo();
  const alta = await api('gestion/entidades', 'POST', { id, nombre: 'Promotores ejemplo', tipo: 'promotores' });
  assert.deepEqual(alta, { item: { id, nombre: 'Promotores ejemplo', tipo: 'promotores', nif: null, direccion: null, estado: 'pendiente', version: 1 } });
  // Repetir el POST con el MISMO cuerpo no duplica; con otro cuerpo es 409.
  const repetida = await api('gestion/entidades', 'POST', { id, nombre: 'Promotores ejemplo', tipo: 'promotores' });
  assert.equal(repetida.item.id, id); assert.equal(await contar('g_entidades'), 1);
  await assert.rejects(api('gestion/entidades', 'POST', { id, nombre: 'Otro nombre', tipo: 'promotores' }), error(409, 'idempotencia_conflicto'));
  await assert.rejects(api('gestion/entidades', 'POST', { id: 'no-es-uuid', nombre: 'X', tipo: 'autonomo' }), error(400, 'id_invalido'));
  await assert.rejects(api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'X', tipo: 'autonomo', extra: 1 }), error(400, 'campo_desconocido'));
  // Activar sin identificación fiscal no es posible; el perfil incompleto sigue visible.
  await assert.rejects(api(`gestion/entidades/${id}`, 'PATCH', { version: 1, estado: 'activa' }), error(400, 'nif_requerido'));
  await assert.rejects(api(`gestion/entidades/${id}`, 'PATCH', { estado: 'activa' }), error(400, 'version_requerida'));
  const activa = await api(`gestion/entidades/${id}`, 'PATCH', { version: 1, estado: 'activa', nif: ' b12345678 ' });
  assert.equal(activa.item.estado, 'activa'); assert.equal(activa.item.nif, 'B12345678'); assert.equal(activa.item.version, 2);
  // Versión antigua: 409 sin pisar y sin fila de auditoría fantasma.
  const auditadas = await contar('g_auditoria');
  await assert.rejects(api(`gestion/entidades/${id}`, 'PATCH', { version: 1, nombre: 'Pisado' }), error(409, 'version_conflicto'));
  assert.equal(await contar('g_auditoria'), auditadas);
  assert.equal((await api(`gestion/entidades`)).items[0].nombre, 'Promotores ejemplo');
  await assert.rejects(api(`gestion/entidades/${nuevo()}`, 'PATCH', { version: 1 }), error(404, 'not_found'));
  await assert.rejects(api('gestion/entidades/abc', 'PATCH', { version: 1 }), error(404, 'not_found'));
  const cat = await api('gestion/catalogos');
  assert.deepEqual(cat.negocios, ['velai', 'coches', 'dialogos', 'comun']);
  assert.deepEqual(cat.socios, [{ email: 'dos@velai.test', nombre: 'Dos' }, { email: 'uno@velai.test', nombre: 'Uno' }]);
  assert.equal(cat.entidades.length, 1); assert.deepEqual(cat.cuentas, []);
  // La auditoría es append-only también por debajo del código.
  assert.ok(await contar('g_auditoria') >= 2);
  await assert.rejects(DB.exec("UPDATE g_auditoria SET actor='x'"), /g_auditoria_inmutable/);
  await assert.rejects(DB.exec('DELETE FROM g_auditoria'), /g_auditoria_inmutable/);
});

test('cuentas: moneda, saldo pendiente de conciliar y entidad; cambiar moneda con uso es 409', async (t) => {
  const { api, cuenta, prestamo } = await fixture(t);
  await assert.rejects(cuenta({ moneda: 'USD' }), error(400, 'moneda_invalida'));
  await assert.rejects(cuenta({ conciliada: 1 }), error(400, 'fecha_saldo_requerida'));
  await assert.rejects(cuenta({ saldo_inicial: 10.5 }), error(400, 'saldo_invalido'));
  await assert.rejects(cuenta({ entidad_id: nuevo() }), error(400, 'entidad_invalida'));
  const q = (await cuenta({ saldo_inicial: 100000, fecha_saldo: '2026-01-01', conciliada: 1 })).item;
  assert.equal(q.conciliada, 1);
  const cop = (await cuenta({ nombre: 'Caja COP', moneda: 'COP' })).item;
  assert.deepEqual((await api('gestion/cuentas')).items.map((c) => c.moneda), ['COP', 'EUR']);
  await assert.rejects(prestamo(cop.id), error(400, 'moneda_no_admitida'));
  await prestamo(q.id);
  await assert.rejects(api(`gestion/cuentas/${q.id}`, 'PATCH', { version: 1, moneda: 'COP' }), error(409, 'cuenta_en_uso'));
  const r = await api(`gestion/cuentas/${q.id}`, 'PATCH', { version: 1, conciliada: 0 });
  assert.equal(r.item.conciliada, 0); assert.equal(r.item.version, 2);
  // Sin conciliar, el resumen lo dice: pendiente, no verificado.
  assert.equal((await api('gestion/resumen?moneda=EUR')).cuentas[0].estado_saldo, 'pendiente');
});

test('calendario francés: interés entero por mes, última cuota cierra el principal, fechas con clamping', () => {
  const filas = calendario({ ...PRESTAMO });
  assert.equal(filas.length, 12);
  assert.deepEqual({ ...filas[0], fecha: filas[0].fecha }, { numero: 1, fecha: '2026-01-31', cuota: 106619, interes: 12000, capital: 94619, saldo: 1105381, pagado: 0, capital_pagado: 0, estado: 'pendiente' });
  assert.deepEqual(filas.slice(0, 4).map((f) => f.fecha), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  let saldo = PRESTAMO.principal;
  for (const f of filas) { assert.equal(f.interes, interesMensual(saldo, PRESTAMO.tin_bp)); assert.equal(f.cuota, f.capital + f.interes); saldo -= f.capital; assert.equal(f.saldo, saldo); }
  assert.equal(filas.reduce((s, f) => s + f.capital, 0), PRESTAMO.principal);
  assert.equal(filas.at(-1).saldo, 0); assert.equal(filas.at(-1).capital, 105558); assert.equal(filas.at(-1).cuota, 106614);
  assert.equal(calendario({ ...PRESTAMO, primer_vencimiento: null })[3].fecha, null);
  assert.equal(sumarMeses('2024-01-31', 1), '2024-02-29'); assert.equal(sumarMeses('2026-11-30', 3), '2027-02-28'); assert.equal(sumarMeses('2026-12-15', 1), '2027-01-15');
  assert.throws(() => validarCalendario({ ...PRESTAMO, cuota: 12000 }), error(400, 'cuota_insuficiente'));
  assert.throws(() => validarCalendario({ ...PRESTAMO, cuota: 1200000 }), error(400, 'cuota_excesiva'));
});

test('préstamo: alta sin caja, desembolso único como financiación, pagos con desglose y reverso espejo', async (t) => {
  const { api, cuenta, prestamo, legado, movimientos, contar, DB } = await fixture(t);
  const q = (await cuenta()).item;
  await assert.rejects(prestamo(q.id, { fecha_abono: '2026-01-15' }), error(400, 'usar_desembolso'));
  await assert.rejects(prestamo(q.id, { cuota: 12000 }), error(400, 'cuota_insuficiente'));
  await assert.rejects(prestamo(q.id, { reserva_cuotas: 13 }), error(400, 'reserva_invalida'));
  const p = (await prestamo(q.id)).item;
  assert.equal(p.fecha_abono, null); assert.deepEqual(p.condiciones, PRESTAMO.condiciones); assert.equal(p.version, 1);
  // El alta no toca el libro: ni ingreso, ni gasto, ni caja.
  assert.equal((await movimientos()).length, 0);
  let r = await api(`gestion/prestamos/${p.id}/resumen`);
  assert.equal(r.estado, 'pendiente_desembolso'); assert.equal(r.desembolsado, 0); assert.equal(r.reserva_restante, 0); assert.equal(r.principal_pendiente, 1200000);
  assert.equal(r.calendario.length, 12); assert.equal(r.reserva_inicial, 3 * 106619);
  await assert.rejects(api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id: nuevo(), numero: 1, fecha: '2026-01-31', importe: 106619, capital: 94619, interes: 12000 }), error(409, 'prestamo_sin_desembolso'));

  // Desembolso: la cifra tiene que ser el principal (bruto) o principal − apertura (neto).
  await assert.rejects(api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-15', importe: 1000000, apertura: 12000 }), error(400, 'desembolso_no_coincide'));
  const dId = nuevo();
  const d = await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: dId, fecha: '2026-01-15', importe: 1188000, apertura: 12000 });
  assert.equal(d.item.fecha_abono, '2026-01-15'); assert.equal(d.resumen.desembolsado, 1200000); assert.equal(d.resumen.estado, 'vigente'); assert.equal(d.resumen.reserva_restante, 319857);
  let movs = await movimientos();
  assert.deepEqual(movs.map((m) => [m.tipo, m.naturaleza, m.importe, m.signo, m.origen_tipo, m.cuenta_id]),
    [['ingreso', 'financiacion', 1200000, 1, 'prestamo_desembolso', q.id], ['gasto', 'financiero', 12000, 1, 'prestamo_desembolso', q.id]]);
  // Repetir el mismo desembolso no duplica; otro id es 409; otro cuerpo con el mismo id es 409.
  await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: dId, fecha: '2026-01-15', importe: 1188000, apertura: 12000 });
  await assert.rejects(api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-15', importe: 1200000, apertura: 12000 }), error(409, 'ya_desembolsado'));
  await assert.rejects(api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: dId, fecha: '2026-01-16', importe: 1188000, apertura: 12000 }), error(409, 'idempotencia_conflicto'));
  assert.equal((await movimientos()).length, 2);
  // Libro legado: la financiación no es venta ni beneficio, pero sí caja; la apertura es gasto.
  let l = await legado();
  assert.deepEqual(l.monedas.EUR, { ingresos: 0, gastos: 12000, egresos: 0, beneficio: -12000, caja: 1188000, sin_repartir: -12000 });
  assert.deepEqual(l.financiacion.EUR, { entradas: 1200000, salidas: 0, neto: 1200000 });
  // Con el abono confirmado, principal y cuenta ya son hechos.
  await assert.rejects(api(`gestion/prestamos/${p.id}`, 'PATCH', { version: 2, principal: 1 }), error(409, 'prestamo_desembolsado'));

  // Pago de la cuota 1: desglose que cuadra, sin sobrepagar la cuota ni el principal.
  const pago = (b) => api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id: nuevo(), numero: 1, fecha: '2026-01-31', importe: 106619, capital: 94619, interes: 12000, ...b });
  await assert.rejects(pago({ importe: 106618 }), error(400, 'desglose_no_cuadra'));
  await assert.rejects(pago({ capital: 1200001, importe: 1212001 }), error(400, 'capital_excede_principal'));
  await assert.rejects(pago({ capital: 94620, importe: 106620 }), error(400, 'cuota_sobrepagada'));
  await assert.rejects(pago({ fecha: '2026-01-10' }), error(400, 'fecha_anterior_al_abono'));
  await assert.rejects(pago({ numero: 13 }), error(400, 'numero_invalido'));
  const pagoId = nuevo();
  const pg = await pago({ id: pagoId, nota: 'Cargo en cuenta' });
  assert.equal(pg.item.estado, 'activo'); assert.equal(pg.item.registrado_por, SOCIO.email);
  assert.equal(pg.resumen.principal_pendiente, 1105381); assert.equal(pg.resumen.pagado_cuotas, 106619); assert.equal(pg.resumen.reserva_restante, 319857 - 106619);
  assert.equal(pg.resumen.calendario[0].estado, 'pagada'); assert.equal(pg.resumen.calendario[0].capital_pagado, 94619); assert.equal(pg.resumen.calendario[1].estado, 'pendiente');
  await assert.rejects(pago({ capital: 1, interes: 0, importe: 1 }), error(400, 'cuota_sobrepagada'));
  movs = await movimientos();
  assert.deepEqual(movs.slice(2).map((m) => [m.tipo, m.naturaleza, m.importe, m.origen_tipo, m.origen_id]), [['egreso', 'financiacion', 94619, 'prestamo_pago', pagoId], ['gasto', 'financiero', 12000, 'prestamo_pago', pagoId]]);
  l = await legado();
  assert.deepEqual(l.monedas.EUR, { ingresos: 0, gastos: 24000, egresos: 0, beneficio: -24000, caja: 1081381, sin_repartir: -24000 });
  assert.deepEqual(l.financiacion.EUR, { entradas: 1200000, salidas: 94619, neto: 1105381 });
  // Pago parcial de la cuota 2 y bloqueo del calendario mientras haya pagos.
  const parcial = await pago({ numero: 2, fecha: '2026-02-28', importe: 50000, capital: 38946, interes: 11054 });
  assert.equal(parcial.resumen.calendario[1].estado, 'parcial'); assert.equal(parcial.resumen.calendario[1].pagado, 50000);
  await assert.rejects(api(`gestion/prestamos/${p.id}`, 'PATCH', { version: parcial.resumen.prestamo.version, cuota: 106620 }), error(409, 'prestamo_con_pagos'));
  const renombrado = await api(`gestion/prestamos/${p.id}`, 'PATCH', { version: parcial.resumen.prestamo.version, nombre: 'Préstamo renombrado', condiciones: [] });
  assert.equal(renombrado.item.nombre, 'Préstamo renombrado'); assert.deepEqual(renombrado.item.condiciones, []); assert.equal(renombrado.item.version, parcial.resumen.prestamo.version + 1);

  // Las partidas de gestión son inmutables desde el panel legado, por código y por trigger.
  const partida = movs[2];
  for (const method of ['PATCH', 'DELETE']) await assert.rejects(api(`finanzas/movimientos/${partida.id}`, method, { importe: 1 }), error(409, 'movimiento_de_gestion'));
  await assert.rejects(DB.prepare("UPDATE fin_movimientos SET nota='x' WHERE id=?").bind(partida.id).run(), /fin_movimiento_gestion/);
  await assert.rejects(DB.prepare('DELETE FROM fin_movimientos WHERE id=?').bind(partida.id).run(), /fin_movimiento_gestion/);
  assert.equal(await contar('fin_movimientos'), 6);

  // Reverso explícito: fila espejo, partidas con signo -1 y el pago marcado; una sola vez.
  const revId = nuevo();
  const rev = await api(`gestion/prestamos/${p.id}/pagos/${pagoId}/revertir`, 'POST', { id: revId, fecha: '2026-02-01', motivo: 'Cargo duplicado por el banco' });
  assert.equal(rev.item.clase, 'reverso'); assert.equal(rev.item.pago_id, pagoId); assert.equal(rev.item.importe, 106619);
  assert.equal(rev.resumen.principal_pendiente, 1200000 - 38946); assert.equal(rev.resumen.calendario[0].estado, 'pendiente'); assert.equal(rev.resumen.calendario[0].pagado, 0);
  assert.equal(rev.resumen.reserva_restante, 319857 - 50000);
  assert.equal(rev.resumen.pagos.find((x) => x.id === pagoId).estado, 'revertido');
  const espejo = (await movimientos()).filter((m) => m.origen_tipo === 'reverso');
  assert.deepEqual(espejo.map((m) => [m.tipo, m.naturaleza, m.importe, m.signo, m.origen_id, m.fecha]), [['egreso', 'financiacion', 94619, -1, revId, '2026-02-01'], ['gasto', 'financiero', 12000, -1, revId, '2026-02-01']]);
  l = await legado();
  assert.deepEqual(l.monedas.EUR, { ingresos: 0, gastos: 12000 + 11054, egresos: 0, beneficio: -(12000 + 11054), caja: 1188000 - 50000, sin_repartir: -(12000 + 11054) });
  assert.deepEqual(l.financiacion.EUR, { entradas: 1200000, salidas: 38946, neto: 1200000 - 38946 });
  await api(`gestion/prestamos/${p.id}/pagos/${pagoId}/revertir`, 'POST', { id: revId, fecha: '2026-02-01', motivo: 'Cargo duplicado por el banco' });
  await assert.rejects(api(`gestion/prestamos/${p.id}/pagos/${pagoId}/revertir`, 'POST', { id: nuevo(), fecha: '2026-02-01', motivo: 'otra vez' }), error(409, 'pago_revertido'));
  await assert.rejects(api(`gestion/prestamos/${p.id}/pagos/${revId}/revertir`, 'POST', { id: nuevo(), fecha: '2026-02-01', motivo: 'reverso del reverso' }), error(404, 'not_found'));
  assert.equal(await contar('g_pagos', "clase='reverso'"), 1);
  // Nada se borra: ni el pago, ni el reverso, ni sus importes se corrigen a mano.
  await assert.rejects(DB.prepare('DELETE FROM g_pagos WHERE id=?').bind(pagoId).run(), /g_pago_inmutable/);
  await assert.rejects(DB.prepare('UPDATE g_pagos SET importe=1 WHERE id=?').bind(revId).run(), /g_pago_inmutable/);
});

test('CSV y listado legados clasifican las partidas de gestión y firman los reversos en negativo', async (t) => {
  const { call, api, cuenta, prestamo } = await fixture(t);
  const q = (await cuenta()).item, p = (await prestamo(q.id)).item;
  await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-15', importe: 1200000, apertura: 0 });
  const pagoId = nuevo();
  await api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id: pagoId, numero: 1, fecha: '2026-01-31', importe: 106619, capital: 94619, interes: 12000 });
  await api(`gestion/prestamos/${p.id}/pagos/${pagoId}/revertir`, 'POST', { id: nuevo(), fecha: '2026-02-01', motivo: 'error' });
  const text = await (await call('finanzas/export.csv')).text();
  assert.match(text.split('\r\n')[0], /,naturaleza,origen_tipo,evento_id,evento_id_efectivo$/);
  assert.match(text, /"-946\.19"/); assert.match(text, /"-120\.00"/); assert.match(text, /"12000\.00"/); assert.match(text, /"financiacion"/);
  const lista = (await api('finanzas/movimientos')).movimientos;
  assert.equal(lista.length, 5); assert.ok(lista.every((m) => m.origen_tipo && m.naturaleza));
  // Un movimiento manual sigue naciendo 'operativo' y editable, como siempre.
  const conceptos = (await api('finanzas/conceptos')).conceptos;
  const manual = await api('finanzas/movimientos', 'POST', { tipo: 'ingreso', moneda: 'EUR', importe: 5000, fecha: '2026-02-10', concepto_id: conceptos.ingreso[0].id });
  await api(`finanzas/movimientos/${manual.id}`, 'PATCH', { importe: 6000 });
  const r = await api('finanzas/resumen');
  assert.equal(r.monedas.EUR.ingresos, 6000); assert.equal(r.monedas.EUR.caja, 1200000 + 6000);
  // Los conceptos que firman gestión existen con clave estable y salen en el catálogo.
  assert.ok(conceptos.ingreso.some((c) => c.clave === 'g_financiacion'));
  assert.ok(conceptos.gasto.some((c) => c.clave === 'g_financiero') && conceptos.gasto.some((c) => c.clave === 'g_compra'));
  assert.ok(conceptos.egreso.some((c) => c.clave === 'g_capital') && conceptos.egreso.some((c) => c.clave === 'g_reembolso_socio'));
});

test('un fallo en la segunda partida revierte el pago entero: ni g_pagos, ni caja, ni idempotencia', async (t) => {
  const { api, cuenta, prestamo, contar, DB } = await fixture(t);
  const q = (await cuenta()).item, p = (await prestamo(q.id)).item;
  await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-15', importe: 1200000, apertura: 12000 });
  await DB.exec("CREATE TRIGGER fallo_partida BEFORE INSERT ON fin_movimientos WHEN NEW.importe=777 BEGIN SELECT RAISE(ABORT,'fallo deliberado'); END;");
  const id = nuevo();
  await assert.rejects(api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id, numero: 1, fecha: '2026-01-31', importe: 94619 + 777, capital: 94619, interes: 777 }), /fallo deliberado/);
  assert.equal(await contar('g_pagos'), 0); assert.equal(await contar('fin_movimientos'), 2); assert.equal(await contar('g_idempotencia', `clave='${id}'`), 0);
  assert.equal(await contar('g_auditoria', "accion='prestamo_pago'"), 0);
  await DB.exec('DROP TRIGGER fallo_partida;');
  // Y el mismo id, ya sin fallo, entra limpio (no quedó una idempotencia a medias).
  const ok = await api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id, numero: 1, fecha: '2026-01-31', importe: 94619 + 777, capital: 94619, interes: 777 });
  assert.equal(ok.item.id, id); assert.equal(await contar('fin_movimientos'), 4);
});

test('dos POST simultáneos con el mismo id crean UNA fila y los dos reciben el mismo item', async (t) => {
  const { api, contar } = await fixture(t);
  const id = nuevo(), body = { id, nombre: 'Cuenta carrera', moneda: 'EUR', saldo_inicial: 0 };
  const [a, b] = await Promise.all([api('gestion/cuentas', 'POST', body), api('gestion/cuentas', 'POST', body)]);
  assert.deepEqual(a, b); assert.equal(await contar('g_cuentas'), 1); assert.equal(await contar('g_idempotencia'), 1);
  // El mismo id en OTRA ruta tampoco cuela: la clave es global.
  await assert.rejects(api('gestion/entidades', 'POST', { id, nombre: 'X', tipo: 'autonomo' }), error(409, 'idempotencia_conflicto'));
});

test('compras: compromiso, pago de socio sin caja común, pago de cuenta con UNA salida, compra real y reembolso', async (t) => {
  const { api, cuenta, compra, legado, movimientos, contar } = await fixture(t);
  const q = (await cuenta({ saldo_inicial: 100000 })).item;
  const cop = (await cuenta({ nombre: 'Caja COP', moneda: 'COP' })).item;
  await assert.rejects(compra({ negocio: 'otro' }), error(400, 'negocio_invalido'));
  await assert.rejects(compra({ estado: 'comprada' }), error(400, 'estado_invalido'));
  await assert.rejects(compra({ prestamo_id: nuevo() }), error(400, 'prestamo_invalido'));
  const c = (await compra({ fecha_prevista: '2026-03-01' })).item;
  assert.deepEqual([c.estado, c.estimado, c.real, c.pagado, c.pendiente, c.categoria, c.documentos_count, c.version], ['prevista', 50000, null, 0, 50000, 'equipamiento', 0, 1]);
  const pagar = (b) => api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-03-01', importe: 10000, pagador: 'cuenta', cuenta_id: q.id, ...b });
  // Prevista no se paga: primero se compromete.
  await assert.rejects(pagar({}), error(409, 'compra_no_comprometida'));
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: 1, estado: 'comprada' }), error(400, 'usar_comprar'));
  const comprometida = await api(`gestion/compras/${c.id}`, 'PATCH', { version: 1, estado: 'comprometida' });
  assert.equal(comprometida.item.estado, 'comprometida'); assert.equal(comprometida.item.version, 2);
  // Un socio adelanta 300 €: reconocido en la compra, sin salida de caja común.
  await assert.rejects(pagar({ pagador: 'socio', socio: 'nadie@velai.test', cuenta_id: undefined }), error(400, 'socio_desconocido'));
  await assert.rejects(pagar({ pagador: 'socio', socio: 'dos@velai.test' }), error(400, 'pagador_invalido'));
  const anticipoId = nuevo();
  const anticipo = await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: anticipoId, fecha: '2026-03-01', importe: 30000, pagador: 'socio', socio: 'DOS@velai.test' });
  assert.equal(anticipo.item.socio, 'dos@velai.test'); assert.equal(anticipo.compra.pagado, 30000); assert.equal(anticipo.compra.pendiente, 20000);
  assert.equal((await movimientos()).length, 0);
  // La cuenta común paga 100 €: una sola partida, gasto operativo con cuenta.
  await assert.rejects(pagar({ importe: 25000 }), error(400, 'importe_supera_pendiente'));
  await assert.rejects(pagar({ cuenta_id: cop.id }), error(400, 'moneda_distinta'));
  const cuentaPagoId = nuevo();
  const pc = await pagar({ id: cuentaPagoId });
  assert.equal(pc.compra.pagado, 40000); assert.equal(pc.compra.pendiente, 10000);
  let movs = await movimientos();
  assert.deepEqual(movs.map((m) => [m.tipo, m.naturaleza, m.importe, m.origen_tipo, m.cuenta_id]), [['gasto', 'compra', 10000, 'compra_pago', q.id]]);
  let l = await legado(); assert.equal(l.monedas.EUR.gastos, 0); assert.equal(l.monedas.EUR.caja, -10000);
  // Comprar fija el precio real y libera el compromiso; no puede ser menor que lo pagado.
  await assert.rejects(api(`gestion/compras/${c.id}/comprar`, 'POST', { version: pc.compra.version, real: 30000, fecha: '2026-03-02' }), error(400, 'real_inferior_a_pagado'));
  const comprada = await api(`gestion/compras/${c.id}/comprar`, 'POST', { version: pc.compra.version, real: 60000, fecha: '2026-03-02', comprador: 'Uno', proveedor: 'Proveedor ejemplo' });
  assert.deepEqual([comprada.item.estado, comprada.item.real, comprada.item.fecha_compra, comprada.item.comprador, comprada.item.pendiente, comprada.item.version], ['comprada', 60000, '2026-03-02', 'Uno', 20000, pc.compra.version + 1]);
  await assert.rejects(api(`gestion/compras/${c.id}/comprar`, 'POST', { version: comprada.item.version, real: 60000, fecha: '2026-03-02' }), error(409, 'compra_cerrada'));
  // Comprada: metadatos sí; importes, moneda y estado no.
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: comprada.item.version, estimado: 1 }), error(409, 'compra_cerrada'));
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: comprada.item.version, estado: 'cancelada' }), error(409, 'compra_cerrada'));
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: comprada.item.version, real: 1 }), error(400, 'campo_no_editable'));
  const nota = await api(`gestion/compras/${c.id}`, 'PATCH', { version: comprada.item.version, nota: 'Falta la factura del proveedor', proveedor: 'Proveedor corregido' });
  assert.equal(nota.item.nota, 'Falta la factura del proveedor'); assert.equal(nota.item.real, 60000); assert.equal(nota.item.version, comprada.item.version + 1);
  // Reembolso parcial al socio desde caja: UNA salida clasificada, sin segundo gasto.
  const reembolsar = (b) => api(`gestion/compras/${c.id}/reembolsos`, 'POST', { id: nuevo(), pago_id: anticipoId, cuenta_id: q.id, fecha: '2026-03-05', importe: 20000, ...b });
  await assert.rejects(reembolsar({ pago_id: cuentaPagoId }), error(400, 'pago_no_es_anticipo'));
  await assert.rejects(reembolsar({ importe: 30001 }), error(400, 'reembolso_supera_anticipo'));
  await assert.rejects(reembolsar({ cuenta_id: cop.id }), error(400, 'moneda_distinta'));
  const re = await reembolsar({});
  assert.equal(re.item.clase, 'reembolso'); assert.equal(re.compra.pagado, 40000);
  await assert.rejects(reembolsar({ importe: 10001 }), error(400, 'reembolso_supera_anticipo'));
  movs = await movimientos();
  assert.deepEqual(movs.at(-1) && [movs.at(-1).tipo, movs.at(-1).naturaleza, movs.at(-1).importe, movs.at(-1).origen_tipo], ['egreso', 'reembolso_socio', 20000, 'compra_reembolso']);
  l = await legado(); assert.deepEqual(l.monedas.EUR, { ingresos: 0, gastos: 0, egresos: 20000, beneficio: 0, caja: -30000, sin_repartir: -30000 });
  // Un anticipo con reembolsos no se revierte; el pago de cuenta sí, con su espejo.
  await assert.rejects(api(`gestion/compras/${c.id}/pagos/${anticipoId}/revertir`, 'POST', { id: nuevo(), fecha: '2026-03-06', motivo: 'x' }), error(409, 'pago_con_reembolsos'));
  const rev = await api(`gestion/compras/${c.id}/pagos/${cuentaPagoId}/revertir`, 'POST', { id: nuevo(), fecha: '2026-03-06', motivo: 'Cargo devuelto' });
  assert.equal(rev.compra.pagado, 30000); assert.equal(rev.compra.pendiente, 30000);
  l = await legado(); assert.equal(l.monedas.EUR.gastos, 0); assert.equal(l.monedas.EUR.caja, -20000);
  assert.equal(await contar('fin_movimientos'), 3);
  // Resumen: saldos por cuenta, por negocio y por socio; previsto aparte de comprometido.
  const prevista = (await compra({ negocio: 'velai', estimado: 7000 })).item;
  const r = await api('gestion/resumen?moneda=EUR');
  const cuentaR = r.cuentas.find((x) => x.id === q.id);
  assert.deepEqual([cuentaR.saldo, cuentaR.reserva, cuentaR.disponible, cuentaR.estado_saldo], [100000 - 20000, 0, 80000, 'pendiente']);
  assert.deepEqual(r.compras.por_negocio.find((n) => n.negocio === 'coches'), { negocio: 'coches', previsto: 0, comprometido: 0, comprado: 60000, pagado: 30000, pendiente: 30000 });
  assert.deepEqual(r.compras.por_negocio.find((n) => n.negocio === 'velai'), { negocio: 'velai', previsto: 7000, comprometido: 0, comprado: 0, pagado: 0, pendiente: 0 });
  assert.deepEqual(r.socios, [{ email: 'dos@velai.test', nombre: 'Dos', adelantado: 30000, reembolsado: 20000, saldo: 10000 }]);
  assert.equal(r.totales.compromisos_pendientes, 30000); assert.equal(r.totales.previsto, 7000); assert.equal(r.totales.saldo_socios, 10000);
  assert.equal(r.totales.disponible_tras_compromisos, 80000 - 30000 - 10000);
  assert.equal((await api('gestion/resumen?moneda=COP')).cuentas.length, 1);
  // Cancelar libera el compromiso sin borrar: solo sin pagos vivos.
  const cancelada = await api(`gestion/compras/${prevista.id}`, 'PATCH', { version: 1, estado: 'cancelada' });
  assert.equal(cancelada.item.estado, 'cancelada'); assert.equal(cancelada.item.pendiente, 0);
  await assert.rejects(api(`gestion/compras/${prevista.id}`, 'PATCH', { version: 2, nota: 'x' }), error(409, 'compra_cancelada'));
  assert.equal((await api('gestion/compras?estado=cancelada')).items.length, 1);
  assert.equal((await api('gestion/compras?negocio=coches')).items[0].id, c.id);
  await assert.rejects(api('gestion/compras?estado=rara'), error(400, 'estado_invalido'));
  assert.equal((await api(`gestion/compras/${c.id}`)).item.pagado, 30000);
  await assert.rejects(api(`gestion/compras/${nuevo()}`), error(404, 'not_found'));
});

test('resumen: la reserva de cuotas se resta UNA vez del disponible y solo con el abono confirmado', async (t) => {
  const { api, cuenta, prestamo } = await fixture(t);
  const q = (await cuenta({ saldo_inicial: 50000 })).item;
  const p = (await prestamo(q.id)).item;
  let r = await api('gestion/resumen');
  assert.deepEqual([r.cuentas[0].saldo, r.cuentas[0].reserva, r.cuentas[0].disponible], [50000, 0, 50000]);
  assert.deepEqual(r.prestamos[0], { id: p.id, nombre: p.nombre, cuenta_id: q.id, estado: 'pendiente_desembolso', principal: 1200000, desembolsado: 0, principal_pendiente: 1200000, reserva_inicial: 319857, reserva_restante: 0, pagado_cuotas: 0 });
  assert.equal(r.totales.deuda_pendiente, 0); assert.equal(r.totales.deuda_sin_desembolsar, 1200000);
  await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-15', importe: 1200000, apertura: 12000 });
  r = await api('gestion/resumen');
  assert.deepEqual([r.cuentas[0].saldo, r.cuentas[0].reserva, r.cuentas[0].disponible], [50000 + 1200000 - 12000, 319857, 50000 + 1200000 - 12000 - 319857]);
  assert.deepEqual([r.totales.saldo, r.totales.reservas, r.totales.disponible, r.totales.deuda_pendiente], [1238000, 319857, 1238000 - 319857, 1200000]);
  await api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id: nuevo(), numero: 1, fecha: '2026-01-31', importe: 106619, capital: 94619, interes: 12000 });
  r = await api('gestion/resumen');
  // El pago sale de la cuenta y consume reserva: no se resta dos veces.
  assert.deepEqual([r.cuentas[0].saldo, r.cuentas[0].reserva, r.cuentas[0].disponible], [1238000 - 106619, 319857 - 106619, 1238000 - 319857]);
  assert.equal(r.prestamos[0].principal_pendiente, 1105381);
});

test('documentos privados: multipart validado por bytes, clave propia, descarga protegida, dedupe y limpieza', async (t) => {
  const { api, call, cuenta, prestamo, objects, env, DB, contar } = await fixture(t);
  const q = (await cuenta()).item, p = (await prestamo(q.id)).item;
  const subir = (campos = {}, bytes = bytesDe(), headers = {}) => {
    const form = new FormData();
    const todos = { id: nuevo(), tipo: 'prestamo', objeto_id: p.id, clase: 'contrato', nombre: 'Contrato préstamo ñ.PDF', ...campos };
    for (const [k, v] of Object.entries(todos)) if (v != null) form.set(k, v);
    form.set('archivo', new File([bytes], 'subida.bin', { type: 'application/octet-stream' }));
    return call('gestion/documentos', 'POST', form, SOCIO, headers);
  };
  const docId = nuevo();
  const r = await (await subir({ id: docId })).json();
  assert.deepEqual([r.item.id, r.item.nombre, r.item.mime, r.item.ext, r.item.bytes, r.item.version, r.item.autor, r.item.clase], [docId, 'Contrato-prestamo-n.pdf', 'application/pdf', 'pdf', 64, 1, SOCIO.email, 'contrato']);
  assert.equal(r.item.key, undefined); assert.match(r.item.sha256, /^[0-9a-f]{64}$/);
  assert.equal(objects.size, 1);
  assert.ok([...objects.keys()][0].startsWith(`gestion/prestamo/${p.id}/${docId}/`));
  // Listado por propietario; el bucket listo se informa.
  const lista = await api(`gestion/documentos?tipo=prestamo&objeto_id=${p.id}`);
  assert.equal(lista.items.length, 1); assert.equal(lista.storage_ready, true); assert.equal(lista.items[0].key, undefined);
  await assert.rejects(api('gestion/documentos?objeto_id=' + p.id), error(400, 'tipo_invalido'));
  // Descarga: por id, nunca por clave; no-store, nosniff, sandbox; inline o adjunto.
  const inline = await call(`gestion/documentos/${docId}/archivo`);
  assert.equal(inline.status, 200); assert.equal(inline.headers.get('Content-Type'), 'application/pdf'); assert.equal(inline.headers.get('Cache-Control'), 'no-store');
  assert.equal(inline.headers.get('X-Content-Type-Options'), 'nosniff'); assert.equal(inline.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
  assert.equal(inline.headers.get('Content-Disposition'), 'inline; filename="Contrato-prestamo-n.pdf"'); assert.equal(inline.headers.get('Content-Length'), '64');
  assert.equal((await call(`gestion/documentos/${docId}/archivo?descargar=1`)).headers.get('Content-Disposition'), 'attachment; filename="Contrato-prestamo-n.pdf"');
  await assert.rejects(call(`gestion/documentos/${nuevo()}/archivo`), error(404, 'not_found'));
  await assert.rejects(call(`gestion/documentos/gestion%2Fprestamo%2Fx.pdf/archivo`), error(404, 'not_found'));
  // Mismo archivo para el mismo propietario: no se guarda otra copia.
  const dup = await (await subir({ id: nuevo() })).json();
  assert.equal(dup.duplicado, true); assert.equal(dup.item.id, docId); assert.equal(objects.size, 1);
  // Mismo id y mismos campos: repetición; mismo id con otra clase: 409.
  assert.equal((await (await subir({ id: docId })).json()).item.id, docId);
  await assert.rejects(subir({ id: docId, clase: 'anexo' }), error(409, 'idempotencia_conflicto'));
  // Otro archivo con el mismo nombre y clase: versión 2 del mismo documento.
  const v2 = await (await subir({ id: nuevo() }, bytesDe('%PDF-1.7 segunda'))).json();
  assert.equal(v2.item.version, 2); assert.equal(objects.size, 2);
  // Formato por bytes y tamaño: HTML camuflado, GIF, vacío y >10 MiB se rechazan sin escribir.
  await assert.rejects(subir({ id: nuevo() }, bytesDe('<html>%PDF-')), error(400, 'formato_invalido'));
  await assert.rejects(subir({ id: nuevo() }, bytesDe('GIF89a')), error(400, 'formato_invalido'));
  await assert.rejects(subir({ id: nuevo() }, new Uint8Array(0)), error(400, 'archivo_vacio'));
  await assert.rejects(subir({ id: nuevo() }, bytesDe(), { 'Content-Length': String(11 * 1024 * 1024) }), error(413, 'archivo_demasiado_grande'));
  const grande = new Uint8Array(10 * 1024 * 1024 + 1); grande.set([137, 80, 78, 71, 13, 10, 26, 10]);
  await assert.rejects(subir({ id: nuevo() }, grande), error(413, 'archivo_demasiado_grande'));
  await assert.rejects(subir({ id: nuevo(), clase: 'Mal Clase' }), error(400, 'clase_invalida'));
  await assert.rejects(subir({ id: nuevo(), objeto_id: nuevo() }), error(404, 'not_found'));
  await assert.rejects(subir({ id: nuevo(), tipo: 'otro' }), error(400, 'tipo_invalido'));
  await assert.rejects(call('gestion/documentos', 'POST', { id: nuevo() }), error(415, 'unsupported_media_type'));
  assert.equal(objects.size, 2); assert.equal(await contar('g_documentos'), 2);
  // Un PNG real se acepta y recibe su extensión aunque el nombre diga otra cosa.
  const png = new Uint8Array(64); png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const foto = await (await subir({ id: nuevo(), clase: 'foto', nombre: '../../etc/passwd.exe' }, png)).json();
  assert.equal(foto.item.nombre, 'etc-passwd.png'); assert.equal(foto.item.mime, 'image/png');
  // Si D1 falla tras subir, se borra SOLO el objeto nuevo; los anteriores siguen.
  await DB.exec("CREATE TRIGGER fallo_doc BEFORE INSERT ON g_documentos BEGIN SELECT RAISE(ABORT,'fallo deliberado'); END;");
  await assert.rejects(subir({ id: nuevo(), clase: 'otro' }, bytesDe('%PDF-1.7 tercera')), error(503, 'documento_no_guardado'));
  assert.equal(objects.size, 3); assert.equal(await contar('g_documentos'), 3);
  await DB.exec('DROP TRIGGER fallo_doc;');
  // Sin binding: 503 claro para subir y para servir; el listado sigue funcionando.
  delete env.FINANCE_DOCS;
  await assert.rejects(subir({ id: nuevo() }), error(503, 'finance_docs_not_configured'));
  await assert.rejects(call(`gestion/documentos/${docId}/archivo`), error(503, 'finance_docs_not_configured'));
  assert.equal((await api(`gestion/documentos?tipo=prestamo&objeto_id=${p.id}`)).storage_ready, false);
  assert.equal(nombreSeguro('', 'pdf'), 'documento.pdf'); assert.equal(nombreSeguro('a'.repeat(100) + '.jpg', 'jpg').length, 64);
});

test('un movimiento conciliable admite su comprobante sin crear otro gasto ni otro pago', async (t) => {
  const { api, contar } = await fixture(t);
  const conceptos = (await api('finanzas/conceptos')).conceptos;
  const movimiento = await api('finanzas/movimientos', 'POST', { tipo: 'gasto', moneda: 'EUR', importe: 3000, fecha: '2026-10-05',
    concepto_id: conceptos.gasto[0].id, nota: 'Gasto adelantado', requiere_conciliacion: true, conciliacion_socio: 'dos@velai.test' });
  const form = new FormData();
  for (const [k,v] of Object.entries({ id: nuevo(), tipo: 'movimiento', objeto_id: movimiento.id, clase: 'justificante', nombre: 'reembolso.pdf' })) form.set(k,v);
  form.set('archivo',new File([bytesDe()],'reembolso.pdf'));
  const documento = await api('gestion/documentos','POST',form);
  assert.equal(documento.item.tipo,'movimiento');
  assert.equal((await api(`gestion/documentos?tipo=movimiento&objeto_id=${movimiento.id}`)).items.length,1);
  assert.equal(await contar('fin_movimientos'),1);
  assert.equal(await contar('g_pagos'),0);
});

test('adjuntos de factura: sin tabla g_facturas no existe el objeto; con ella, el helper informa del estado', async (t) => {
  const { env, DB, call, api } = await fixture(t, { through: '0050' });
  const facturaId = nuevo();
  const subir = () => {
    const form = new FormData();
    for (const [k, v] of Object.entries({ id: nuevo(), tipo: 'factura', objeto_id: facturaId, clase: 'original', nombre: 'factura.pdf' })) form.set(k, v);
    form.set('archivo', new File([bytesDe()], 'factura.pdf'));
    return call('gestion/documentos', 'POST', form);
  };
  assert.deepEqual(await verificarAdjuntoFactura(env, facturaId), { estado: 'not_found', documentos: 0 });
  assert.deepEqual(await verificarAdjuntoFactura(env, 'no-uuid'), { estado: 'not_found', documentos: 0 });
  await assert.rejects(subir(), error(404, 'not_found'));
  assert.deepEqual((await api(`gestion/documentos?tipo=factura&objeto_id=${facturaId}`)).items, []);
  // El módulo fiscal creará la tabla en su migración: aquí se simula lo mínimo.
  await DB.exec(`CREATE TABLE g_facturas (id TEXT PRIMARY KEY); INSERT INTO g_facturas (id) VALUES ('${facturaId}');`);
  assert.deepEqual(await verificarAdjuntoFactura(env, facturaId), { estado: 'sin_adjunto', documentos: 0 });
  assert.equal((await subir()).status, 201);
  assert.deepEqual(await verificarAdjuntoFactura(env, facturaId.toUpperCase()), { estado: 'adjunta', documentos: 1 });
  assert.deepEqual(await verificarAdjuntoFactura(env, nuevo()), { estado: 'not_found', documentos: 0 });
});

test('pagos completos y reversos conservan idempotencia aunque ya no quede saldo pendiente', async (t) => {
  const { api, cuenta, prestamo, compra, contar } = await fixture(t);
  const q = (await cuenta()).item;
  const p = (await prestamo(q.id, { principal: 10000, cuota: 10000, apertura: 0, tin_bp: 0, tae_bp: 0, meses: 1, reserva_cuotas: 1 })).item;
  const d = { id: nuevo(), fecha: '2026-01-01', importe: 10000, apertura: 0 };
  await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', d);
  const pago = { id: nuevo(), numero: 1, fecha: '2026-01-31', importe: 10000, capital: 10000, interes: 0 };
  const path = `gestion/prestamos/${p.id}/pagos`;
  const [a, b] = await Promise.all([api(path, 'POST', pago), api(path, 'POST', pago)]);
  assert.equal(a.item.id, b.item.id);
  assert.equal((await api(path, 'POST', pago)).item.id, pago.id);
  await assert.rejects(api(path, 'POST', { ...pago, importe: 9999, capital: 9999 }), error(409, 'idempotencia_conflicto'));
  const reverso = { id: nuevo(), fecha: '2026-02-01', motivo: 'Corrección de ejemplo' };
  const revpath = `${path}/${pago.id}/revertir`;
  await Promise.all([api(revpath, 'POST', reverso), api(revpath, 'POST', reverso)]);
  assert.equal((await api(path, 'POST', pago)).item.estado, 'revertido');
  assert.equal(await contar('g_pagos'), 2);
  const c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const cp = { id: nuevo(), fecha: '2026-02-01', importe: 10000, pagador: 'cuenta', cuenta_id: q.id };
  const cpPath = `gestion/compras/${c.id}/pagos`;
  await Promise.all([api(cpPath, 'POST', cp), api(cpPath, 'POST', cp)]);
  assert.equal((await api(cpPath, 'POST', cp)).compra.pagado, 10000);
  await assert.rejects(api(cpPath, 'POST', { ...cp, importe: 1 }), error(409, 'idempotencia_conflicto'));
  assert.equal(await contar('g_pagos'), 3);
});

test('dos UUID distintos nunca sobrepagan compra, cuota, principal ni anticipo', async (t) => {
  const { api, cuenta, prestamo, compra, contar } = await fixture(t);
  const q = (await cuenta()).item;
  const unoGana = async (path, body) => {
    const responses = await Promise.allSettled([api(path, 'POST', { ...body, id: nuevo() }), api(path, 'POST', { ...body, id: nuevo() })]);
    assert.equal(responses.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok([400, 409].includes(responses.find((r) => r.status === 'rejected').reason.status));
  };
  const c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  await unoGana(`gestion/compras/${c.id}/pagos`, { fecha: '2026-01-01', importe: 7000, pagador: 'cuenta', cuenta_id: q.id });
  assert.equal((await api(`gestion/compras/${c.id}`)).item.pagado, 7000);
  const p = (await prestamo(q.id, { principal: 10000, cuota: 10000, apertura: 0, tin_bp: 0, tae_bp: 0, meses: 1, reserva_cuotas: 1 })).item;
  await unoGana(`gestion/prestamos/${p.id}/desembolso`, { fecha: '2026-01-01', importe: 10000, apertura: 0 });
  await unoGana(`gestion/prestamos/${p.id}/pagos`, { numero: 1, fecha: '2026-01-31', importe: 7000, capital: 7000, interes: 0 });
  const rp = await api(`gestion/prestamos/${p.id}/resumen`);
  assert.equal(rp.calendario[0].pagado, 7000); assert.equal(rp.principal_pendiente, 3000);
  const cs = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const anticipo = { id: nuevo(), fecha: '2026-01-01', importe: 10000, pagador: 'socio', socio: SOCIO.email };
  await api(`gestion/compras/${cs.id}/pagos`, 'POST', anticipo);
  await unoGana(`gestion/compras/${cs.id}/reembolsos`, { pago_id: anticipo.id, cuenta_id: q.id, fecha: '2026-01-02', importe: 7000 });
  assert.equal((await api('gestion/resumen')).socios[0].saldo, 3000);
  assert.equal(await contar('g_pagos'), 4);
  // No quedan idempotencias del perdedor de ninguna operación.
  assert.equal(await contar('g_idempotencia'), 9); // cuenta, 2 compras, préstamo, abono y 4 pagos
});

test('revertir reembolso restaura anticipo, caja e historial; el disponible no cambia dos veces', async (t) => {
  const { api, cuenta, compra, contar, movimientos } = await fixture(t);
  const q = (await cuenta({ saldo_inicial: 20000 })).item;
  const c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const p = { id: nuevo(), fecha: '2026-01-01', importe: 10000, pagador: 'socio', socio: SOCIO.email };
  await api(`gestion/compras/${c.id}/pagos`, 'POST', p);
  let r = await api('gestion/resumen');
  assert.equal(r.totales.disponible_tras_compromisos, 10000);
  const re = { id: nuevo(), pago_id: p.id, cuenta_id: q.id, fecha: '2026-01-02', importe: 10000 };
  await Promise.all([api(`gestion/compras/${c.id}/reembolsos`, 'POST', re), api(`gestion/compras/${c.id}/reembolsos`, 'POST', re)]);
  await api(`gestion/compras/${c.id}/reembolsos`, 'POST', re);
  assert.equal(await contar('g_pagos'), 2);
  assert.equal((await api('gestion/resumen')).totales.saldo_socios, 0);
  const body = { id: nuevo(), fecha: '2026-01-03', motivo: 'Se cargó una cuenta equivocada' };
  const path = `gestion/compras/${c.id}/pagos/${re.id}/revertir`;
  await api(path, 'POST', body); await api(path, 'POST', body);
  r = await api('gestion/resumen');
  assert.equal(r.totales.saldo_socios, 10000); assert.equal(r.totales.saldo, 20000);
  assert.equal(r.totales.disponible_tras_compromisos, 10000);
  const historial = (await api(`gestion/compras/${c.id}/pagos`)).items;
  assert.equal(historial.length, 3); assert.equal(historial.find((x) => x.id === re.id).estado, 'revertido');
  assert.equal((await movimientos()).reduce((n, x) => n + x.importe * x.signo, 0), 0);
  // Después del reverso puede volver a reembolsarse con otra operación.
  await api(`gestion/compras/${c.id}/reembolsos`, 'POST', { ...re, id: nuevo() });
  assert.equal((await api('gestion/resumen')).totales.saldo_socios, 0);
});

test('carrera entre reembolso y reverso del anticipo no deja dinero devuelto de un pago anulado', async (t) => {
  const { api, cuenta, compra } = await fixture(t);
  const q = (await cuenta()).item, c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const p = { id: nuevo(), fecha: '2026-01-01', importe: 10000, pagador: 'socio', socio: SOCIO.email };
  await api(`gestion/compras/${c.id}/pagos`, 'POST', p);
  const result = await Promise.allSettled([
    api(`gestion/compras/${c.id}/reembolsos`, 'POST', { id: nuevo(), pago_id: p.id, cuenta_id: q.id, fecha: '2026-01-02', importe: 7000 }),
    api(`gestion/compras/${c.id}/pagos/${p.id}/revertir`, 'POST', { id: nuevo(), fecha: '2026-01-02', motivo: 'Corrección' }),
  ]);
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
  const rows = (await api(`gestion/compras/${c.id}/pagos`)).items;
  assert.ok(!(rows.find((x) => x.id === p.id).estado === 'revertido' && rows.some((x) => x.clase === 'reembolso' && x.estado === 'activo')));
});

// Inject a competing mutation after JS validation but before the original batch.
function antesDelBatch(t, env, match, mutation) {
  const original = env.DB.batch;
  let invoked = false;
  env.DB.batch = async (statements) => {
    if (!invoked && statements.some(match)) { invoked = true; await mutation(); }
    return original(statements);
  };
  t.after(() => { env.DB.batch = original; });
  return () => invoked;
}

test('desembolso no usa principal ni cuenta obsoletos si otra edición gana justo antes del batch', async (t) => {
  const { api, cuenta, prestamo, env, contar } = await fixture(t);
  const q = (await cuenta()).item, p = (await prestamo(q.id)).item;
  const disparado = antesDelBatch(t, env, (s) => s.sql.startsWith('INSERT INTO g_idempotencia') && s.args[1].endsWith('/desembolso'),
    () => api(`gestion/prestamos/${p.id}`, 'PATCH', { version: p.version, principal: 1300000 }));
  const d = { id: nuevo(), fecha: '2026-01-01', importe: PRESTAMO.principal, apertura: 0 };
  await assert.rejects(api(`gestion/prestamos/${p.id}/desembolso`, 'POST', d), error(409, 'version_conflicto'));
  assert.equal(disparado(), true); assert.equal(await contar('fin_movimientos'), 0);
  assert.equal(await contar('g_idempotencia', `clave='${d.id}'`), 0);
  assert.equal((await api(`gestion/prestamos/${p.id}`)).item.principal, 1300000);
});

test('pago no usa pendiente antiguo si cancelar o reducir compra gana antes del batch', async (t) => {
  const { api, cuenta, compra, env, contar } = await fixture(t);
  const q = (await cuenta()).item, c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const disparado = antesDelBatch(t, env, (s) => s.sql.startsWith('INSERT INTO g_idempotencia') && s.args[1].endsWith('/pagos'),
    () => api(`gestion/compras/${c.id}`, 'PATCH', { version: c.version, estado: 'cancelada' }));
  await assert.rejects(api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 7000, pagador: 'cuenta', cuenta_id: q.id }), error(409, 'version_conflicto'));
  assert.equal(disparado(), true); assert.equal(await contar('g_pagos'), 0); assert.equal(await contar('fin_movimientos'), 0);
  assert.equal((await api(`gestion/compras/${c.id}`)).item.estado, 'cancelada');
});

test('editar compra no reduce importe por debajo de pagos ni devuelve a prevista una compra pagada', async (t) => {
  const { api, cuenta, compra } = await fixture(t);
  const q = (await cuenta()).item, c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const pagada = (await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 7000, pagador: 'cuenta', cuenta_id: q.id })).compra;
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: pagada.version, estimado: 6000 }), error(400, 'estimado_inferior_a_pagado'));
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: pagada.version, estado: 'prevista' }), error(409, 'compra_con_pagos'));
  assert.equal((await api(`gestion/compras/${c.id}`)).item.pendiente, 3000);
});

test('adjuntos concurrentes conservan siempre bytes del ganador: mismo UUID, distinto UUID y mismo hash', async (t) => {
  const { api, call, compra, objects, contar } = await fixture(t);
  const c = (await compra()).item;
  const subir = (id, firma, clase = 'factura') => {
    const form = new FormData();
    for (const [key, value] of Object.entries({ id, tipo: 'compra', objeto_id: c.id, clase, nombre: 'Prueba.pdf' })) form.set(key, value);
    form.set('archivo', new File([bytesDe(firma)], 'Prueba.pdf'));
    return api('gestion/documentos', 'POST', form);
  };
  const conflictId = nuevo();
  const conflict = await Promise.allSettled([subir(conflictId, '%PDF-1.7 A'), subir(conflictId, '%PDF-1.7 B')]);
  assert.equal(conflict.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(conflict.find((r) => r.status === 'rejected').reason.code, 'idempotencia_conflicto');
  assert.equal(objects.size, 1); assert.equal(await contar('g_documentos'), 1);
  const served = new Uint8Array(await (await call(`gestion/documentos/${conflictId}/archivo`)).arrayBuffer());
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', served)), (b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(hash, conflict.find((r) => r.status === 'fulfilled').value.item.sha256);
  const sameId = nuevo();
  const same = await Promise.all([subir(sameId, '%PDF-1.7 C'), subir(sameId, '%PDF-1.7 C')]);
  assert.equal(same[0].item.id, same[1].item.id); assert.equal(objects.size, 2);
  const aliasIds = [nuevo(), nuevo()];
  const duplicate = await Promise.all(aliasIds.map((id) => subir(id, '%PDF-1.7 D')));
  assert.equal(duplicate[0].item.id, duplicate[1].item.id);
  assert.equal(objects.size, 3); assert.equal(await contar('g_documentos'), 3);
  for (const id of aliasIds) {
    assert.equal((await subir(id, '%PDF-1.7 D')).item.id, duplicate[0].item.id);
    await assert.rejects(subir(id, '%PDF-1.7 archivo cambiado'), error(409, 'idempotencia_conflicto'));
  }
  const metadataId = nuevo();
  const metadata = await Promise.allSettled([subir(metadataId, '%PDF-1.7 E', 'factura'), subir(metadataId, '%PDF-1.7 E', 'contrato')]);
  assert.equal(metadata.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(metadata.find((r) => r.status === 'rejected').reason.code, 'idempotencia_conflicto');
  assert.equal(objects.size, 4);
});

test('movimientos manuales llevan cuenta opcional; preservan NULL histórico y no admiten conceptos internos', async (t) => {
  const { api, cuenta, DB } = await fixture(t);
  const q = (await cuenta({ saldo_inicial: 10000 })).item;
  const cop = (await cuenta({ moneda: 'COP' })).item;
  const conceptos = (await api('finanzas/conceptos')).conceptos;
  const libre = conceptos.ingreso.find((c) => !c.clave);
  const body = { tipo: 'ingreso', importe: 5000, moneda: 'EUR', fecha: '2026-01-01', concepto_id: libre.id };
  const historico = await api('finanzas/movimientos', 'POST', body);
  await api(`finanzas/movimientos/${historico.id}`, 'PATCH', { nota: 'Solo nota' });
  assert.equal((await DB.prepare('SELECT cuenta_id FROM fin_movimientos WHERE id=?').bind(historico.id).first()).cuenta_id, null);
  const nuevoMov = await api('finanzas/movimientos', 'POST', { ...body, cuenta_id: q.id });
  assert.equal((await api('gestion/resumen')).cuentas.find((x) => x.id === q.id).saldo, 15000);
  await assert.rejects(api('finanzas/movimientos', 'POST', { ...body, cuenta_id: cop.id }), error(400, 'moneda_distinta'));
  await assert.rejects(api('finanzas/movimientos', 'POST', { ...body, cuenta_id: nuevo() }), error(400, 'cuenta_invalida'));
  for (const concepto of Object.values(conceptos).flat().filter((x) => x.clave)) {
    await assert.rejects(api('finanzas/movimientos', 'POST', { ...body, tipo: concepto.tipo, concepto_id: concepto.id }), error(400, 'concepto_de_gestion'));
  }
  await api(`finanzas/movimientos/${nuevoMov.id}`, 'PATCH', { cuenta_id: null });
  assert.equal((await api('gestion/resumen')).cuentas.find((x) => x.id === q.id).saldo, 10000);
  assert.ok((await api('finanzas/resumen')).conceptos.every((x) => x.naturaleza));
});

test('SQLite protege cuenta frente a cambio concurrente de moneda/titular, y el API conserva 400/409', async (t) => {
  const { api, cuenta, compra, env, DB } = await fixture(t);
  const q = (await cuenta()).item, c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const disparado = antesDelBatch(t, env, (s) => s.sql.startsWith('INSERT INTO g_idempotencia') && s.args[1].endsWith('/pagos'),
    () => api(`gestion/cuentas/${q.id}`, 'PATCH', { version: q.version, moneda: 'COP' }));
  await assert.rejects(api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 10000, pagador: 'cuenta', cuenta_id: q.id }), error(400, 'moneda_distinta'));
  assert.equal(disparado(), true); assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM g_pagos').first()).n, 0);
  const q2 = (await cuenta()).item;
  await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 10000, pagador: 'cuenta', cuenta_id: q2.id });
  const entidad = (await api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'Titular prueba', tipo: 'sociedad' })).item;
  const completada = (await api(`gestion/cuentas/${q2.id}`, 'PATCH', { version: q2.version, entidad_id: entidad.id })).item;
  await assert.rejects(api(`gestion/cuentas/${q2.id}`, 'PATCH', { version: completada.version, entidad_id: null }), error(409, 'cuenta_en_uso'));
});

test('identidad con histórico fiscal responde 409 por el endpoint de entidades', async (t) => {
  const { api, DB } = await fixture(t);
  const e = (await api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'Titular prueba', tipo: 'sociedad', nif: 'B12345678' })).item;
  const f = nuevo();
  await DB.prepare(`INSERT INTO g_facturas(id,entidad_id,negocio,tipo,estado,origen,moneda,base,iva,retencion,total,lineas_json,root_id,request_hash,created_by,created_at,updated_by,updated_at)
    VALUES (?,?,'velai','emitida','validada','externa','EUR',0,0,0,0,'[]',?,'test','test','2026-01-01','test','2026-01-01')`).bind(f, e.id, f).run();
  await assert.rejects(api(`gestion/entidades/${e.id}`, 'PATCH', { version: e.version, nif: 'B87654321' }), error(409, 'entidad_con_historico_fiscal'));
});

test('lista de más de 500 compras informa total y mantiene completos los importes del resumen', async (t) => {
  const { api, DB } = await fixture(t);
  await DB.exec(`WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<501)
    INSERT INTO g_compras(id,concepto,negocio,moneda,estimado,estado,created_by,created_at,updated_at)
    SELECT 'prueba-'||n,'Compra '||n,'velai','EUR',1,'comprometida','test','2026-01-01','2026-01-01' FROM nums;`);
  const lista = await api('gestion/compras');
  assert.equal(lista.items.length, 500); assert.equal(lista.mas, true); assert.equal(lista.total, 501);
  assert.equal((await api('gestion/resumen')).totales.compromisos_pendientes, 501);
});


test('respuesta D1 perdida después de confirmar conserva el adjunto adoptado y permite reintento', async (t) => {
  const { api, call, compra, objects, env, contar } = await fixture(t);
  const c = (await compra()).item;
  const original = env.DB.batch;
  let perdido = false;
  env.DB.batch = async (statements) => {
    const result = await original(statements);
    if (!perdido && statements.some((s) => s.sql.startsWith('INSERT INTO g_documentos'))) {
      perdido = true; throw new Error('Respuesta de commit perdida');
    }
    return result;
  };
  t.after(() => { env.DB.batch = original; });
  const id = nuevo();
  const form = () => {
    const f = new FormData();
    for (const [key, value] of Object.entries({ id, tipo: 'compra', objeto_id: c.id, clase: 'factura', nombre: 'Prueba.pdf' })) f.set(key, value);
    f.set('archivo', new File([bytesDe()], 'Prueba.pdf'));
    return f;
  };
  assert.equal((await api('gestion/documentos', 'POST', form())).item.id, id);
  assert.equal(perdido, true); assert.equal(objects.size, 1); assert.equal(await contar('g_documentos'), 1);
  assert.equal((await api('gestion/documentos', 'POST', form())).item.id, id);
  assert.equal((await call(`gestion/documentos/${id}/archivo`)).status, 200);
});


test('compra real sin fecha conserva importe y permite completar fecha después sin inventar pago', async (t) => {
  const { api, compra, cuenta, DB, contar } = await fixture(t);
  const c = (await compra({ estimado: 79675 })).item;
  const comprada = (await api(`gestion/compras/${c.id}/comprar`, 'POST', { version: c.version, real: 79675, fecha: null, comprador: 'Uno', proveedor: 'Amazon' })).item;
  assert.equal(comprada.estado, 'comprada'); assert.equal(comprada.real, 79675); assert.equal(comprada.fecha_compra, null);
  assert.equal(comprada.documentos_count, 0); assert.equal(comprada.pendiente, 79675);
  assert.equal(await contar('fin_movimientos'), 0);
  const resumen = await api('gestion/resumen');
  assert.equal(resumen.compras.por_negocio.find((x) => x.negocio === 'coches').comprado, 79675);
  assert.equal(resumen.compras.previsto, 0);
  const q = (await cuenta()).item;
  await assert.rejects(api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: null, importe: 79675, pagador: 'cuenta', cuenta_id: q.id }), error(400, 'fecha_invalida'));
  const corregida = (await api(`gestion/compras/${c.id}`, 'PATCH', { version: comprada.version, fecha_compra: '2026-09-30' })).item;
  assert.equal(corregida.fecha_compra, '2026-09-30'); assert.equal(corregida.version, comprada.version + 1);
  assert.equal(corregida.real, 79675); assert.equal(corregida.pagado, 0);
  const detalle = JSON.parse((await DB.prepare("SELECT detalle FROM g_auditoria WHERE objeto_id=? AND accion='compra_cambio' ORDER BY id DESC LIMIT 1").bind(c.id).first()).detalle);
  assert.equal(detalle.de.fecha_compra, null); assert.equal(detalle.a.fecha_compra, '2026-09-30');
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: comprada.version, fecha_compra: '2026-09-29' }), error(409, 'version_conflicto'));
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: corregida.version, fecha_compra: '2026-02-30' }), error(400, 'fecha_compra_invalida'));
  const prevista = (await compra()).item;
  await assert.rejects(api(`gestion/compras/${prevista.id}`, 'PATCH', { version: prevista.version, fecha_compra: '2026-09-30' }), error(400, 'usar_comprar'));
});

test('completar titular NULL preserva historia sin atribuir, admite reversos y bloquea reasignación posterior', async (t) => {
  const { api, cuenta, compra, prestamo, DB } = await fixture(t);
  const q = (await cuenta()).item;
  const c = (await compra({ estado: 'comprometida', estimado: 10000 })).item;
  const p = (await prestamo(q.id)).item;
  await api(`gestion/prestamos/${p.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: PRESTAMO.principal, apertura: 0 });
  const pago = (await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 10000, pagador: 'cuenta', cuenta_id: q.id })).item;
  const cuota = (await api(`gestion/prestamos/${p.id}/pagos`, 'POST', { id: nuevo(), numero: 1, fecha: '2026-01-31', importe: 106619, capital: 94619, interes: 12000 })).item;
  const entidad = (await api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'Titular completado', tipo: 'sociedad' })).item;
  const otra = (await api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'Otro titular', tipo: 'sociedad' })).item;
  const completada = (await api(`gestion/cuentas/${q.id}`, 'PATCH', { version: q.version, entidad_id: entidad.id })).item;
  assert.equal(completada.entidad_id, entidad.id);
  assert.ok((await DB.prepare('SELECT entidad_id FROM fin_movimientos').all()).results.every((m) => m.entidad_id === null));
  await api(`gestion/compras/${c.id}/pagos/${pago.id}/revertir`, 'POST', { id: nuevo(), fecha: '2026-02-01', motivo: 'Corrección después de completar titular' });
  await api(`gestion/prestamos/${p.id}/pagos/${cuota.id}/revertir`, 'POST', { id: nuevo(), fecha: '2026-02-01', motivo: 'Corrección de cuota anterior' });
  assert.ok((await DB.prepare("SELECT entidad_id FROM fin_movimientos WHERE origen_tipo='reverso'").all()).results.every((m) => m.entidad_id === null));
  await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-02-01', importe: 10000, pagador: 'cuenta', cuenta_id: q.id });
  assert.equal((await DB.prepare('SELECT entidad_id FROM fin_movimientos ORDER BY rowid DESC LIMIT 1').first()).entidad_id, entidad.id);
  await assert.rejects(api(`gestion/cuentas/${q.id}`, 'PATCH', { version: completada.version, entidad_id: otra.id }), error(409, 'cuenta_en_uso'));
  await assert.rejects(api(`gestion/cuentas/${q.id}`, 'PATCH', { version: completada.version, entidad_id: null }), error(409, 'cuenta_en_uso'));
});


test('guardas SQL de cuenta mantienen errores y rechazan INSERT/UPDATE incompatibles por debajo del API', async (t) => {
  const { api, cuenta, DB, contar } = await fixture(t);
  const e1 = (await api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'Titular uno', tipo: 'sociedad' })).item;
  const e2 = (await api('gestion/entidades', 'POST', { id: nuevo(), nombre: 'Titular dos', tipo: 'sociedad' })).item;
  const eur = (await cuenta({ entidad_id: e1.id })).item;
  const cop = (await cuenta({ moneda: 'COP', entidad_id: e1.id })).item;
  const concepto = (await DB.prepare("SELECT id FROM fin_conceptos WHERE tipo='ingreso' AND clave IS NULL LIMIT 1").first()).id;
  const insertar = (cuentaId, entidadId) => DB.prepare(`INSERT INTO fin_movimientos
    (id,tipo,concepto_id,fecha,moneda,importe,cuenta_id,entidad_id,created_by,created_at)
    VALUES (?,'ingreso',?,'2026-01-01','EUR',100,?,?,'test','2026-01-01')`).bind(nuevo(), concepto, cuentaId, entidadId).run();
  await assert.rejects(insertar(nuevo(), e1.id), /cuenta_invalida/);
  await assert.rejects(insertar(cop.id, e1.id), /moneda_distinta/);
  await assert.rejects(insertar(eur.id, e2.id), /entidad_cuenta_distinta/);
  await assert.rejects(insertar(eur.id, null), /entidad_cuenta_distinta/);
  await insertar(eur.id, e1.id);
  const mov = await DB.prepare('SELECT id FROM fin_movimientos').first();
  await assert.rejects(DB.prepare('UPDATE fin_movimientos SET cuenta_id=? WHERE id=?').bind(cop.id, mov.id).run(), /moneda_distinta/);
  await assert.rejects(DB.prepare('UPDATE fin_movimientos SET entidad_id=? WHERE id=?').bind(e2.id, mov.id).run(), /entidad_cuenta_distinta/);
  assert.equal(await contar('fin_movimientos'), 1);
  assert.deepEqual(await DB.prepare('SELECT cuenta_id,entidad_id FROM fin_movimientos WHERE id=?').bind(mov.id).first(), { cuenta_id: eur.id, entidad_id: e1.id });
});

async function eventoFicticio(DB, name = 'Evento ficticio') {
  const tenant_id = nuevo(), id = nuevo(), now = '2026-01-01';
  await DB.prepare('INSERT INTO tenants (id,slug,name,channel_address,system_prompt,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .bind(tenant_id, `evento-${tenant_id}`, 'Cliente ficticio', `web:${tenant_id}`, 'test', now, now).run();
  await DB.prepare('INSERT INTO tenant_events (id,tenant_id,slug,name,starts_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .bind(id, tenant_id, `fiesta-${id}`, name, '2026-10-30T20:00:00Z', now, now).run();
  return { id, tenant_id };
}

test('compras por evento, Hecho independiente y planes históricos: validación y versiones concurrentes', async (t) => {
  const { DB, api, compra, cuenta } = await fixture(t), evento = await eventoFicticio(DB);
  const plan_pagos = [{ fecha: '2026-10-20', importe: 20000 }, { fecha: '2025-03-01', importe: 10000 }];
  const c = (await compra({ negocio: 'dialogos', evento_id: evento.id, estado: 'comprometida', plan_pagos })).item;
  assert.equal(c.evento_id, evento.id); assert.equal(c.hecho, 0); assert.equal(c.hecho_fecha, null);
  assert.equal(c.plan_pagos[0].fecha, '2025-03-01'); assert.equal(c.pagado, 0);
  await compra({ negocio: 'dialogos', concepto: 'Diálogos sin evento' });
  const other = await eventoFicticio(DB, 'Otro evento'); await compra({ negocio: 'dialogos', evento_id: other.id });
  assert.deepEqual((await api(`gestion/compras?evento_id=${evento.id}`)).items.map((r) => r.id), [c.id]);
  assert.equal((await api('gestion/compras?negocio=dialogos&sin_evento=1')).items.length, 1);
  assert.ok((await api('gestion/catalogos')).eventos.some((r) => r.id===evento.id && r.tenant_id===evento.tenant_id));
  const flagged = (await api(`gestion/compras/${c.id}`, 'PATCH', { version: c.version, hecho: true })).item;
  assert.equal(flagged.hecho, 1); assert.equal(flagged.estado, 'comprometida'); assert.equal(flagged.pagado, 0); assert.equal(flagged.hecho_por, SOCIO.email);
  assert.ok(flagged.hecho_fecha);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM fin_movimientos').first()).n, 0);
  const edited = (await api(`gestion/compras/${c.id}`, 'PATCH', { version: flagged.version, concepto: 'Otra descripción' })).item;
  assert.deepEqual(edited.plan_pagos, flagged.plan_pagos); assert.equal(edited.hecho_fecha, flagged.hecho_fecha);
  const raced = await Promise.allSettled([false, true].map((hecho) => api(`gestion/compras/${c.id}`, 'PATCH', { version: edited.version, hecho })));
  assert.equal(raced.filter((r) => r.status==='fulfilled').length, 1);
  assert.equal(raced.find((r) => r.status==='rejected').reason.code, 'version_conflicto');
  let latest = (await api(`gestion/compras/${c.id}`)).item;
  latest = (await api(`gestion/compras/${c.id}`, 'PATCH', { version: latest.version, hecho: false })).item;
  assert.equal(latest.hecho_fecha, null); assert.equal(latest.hecho_por, null);
  const q = (await cuenta()).item;
  await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 1000, pagador: 'cuenta', cuenta_id: q.id });
  latest = (await api(`gestion/compras/${c.id}`)).item;
  assert.equal(latest.hecho, 0); assert.equal(latest.pagado, 1000);
  await assert.rejects(compra({ evento_id: evento.id }), error(400, 'evento_compra_incoherente'));
  await assert.rejects(compra({ negocio: 'dialogos', evento_id: evento.id, moneda: 'COP' }), error(400, 'evento_compra_incoherente'));
  await assert.rejects(compra({ negocio: 'dialogos', evento_id: nuevo() }), error(400, 'evento_invalido'));
  await assert.rejects(api(`gestion/compras/${c.id}`, 'PATCH', { version: latest.version, negocio: 'velai' }), error(400, 'evento_compra_incoherente'));
  for (const hecho of ['true', 2, null]) await assert.rejects(compra({ hecho }), error(400, 'hecho_invalido'));
  for (const plan of [null, {}, Array.from({ length: 21 }, () => ({ fecha: '2026-10-15', importe: 1 })), [{ fecha: '2026-10-15', importe: 1, otro: true }]]) await assert.rejects(compra({ plan_pagos: plan }), error(400, 'plan_pagos_invalido'));
  for (const fecha of ['2026-02-29', '2024-12-31', '2101-01-01']) await assert.rejects(compra({ plan_pagos: [{ fecha, importe: 1 }] }), error(400, 'plan_fecha_invalida'));
  for (const importe of [0, -1, 1.5, '1']) await assert.rejects(compra({ plan_pagos: [{ fecha: '2026-10-15', importe }] }), error(400, 'plan_importe_invalido'));
  await assert.rejects(compra({ plan_pagos: [{ fecha: '2026-10-15', importe: 50001 }] }), error(400, 'plan_supera_importe'));
  await assert.rejects(api(`gestion/compras/${c.id}/comprar`, 'POST', { version: latest.version, real: 20000 }), error(400, 'plan_supera_importe'));
  await assert.rejects(DB.prepare('UPDATE g_compras SET estimado=20000 WHERE id=?').bind(c.id).run(), /plan_supera_importe/);
});

test('resumen evento netea fondo común una vez: reclasificación explícita, compras, socios, reembolsos y reversos', async (t) => {
  const { DB, api, call, compra, cuenta, prestamo } = await fixture(t), evento = await eventoFicticio(DB);
  const q = (await cuenta()).item, loan = (await prestamo(q.id)).item;
  await api(`gestion/prestamos/${loan.id}/desembolso`, 'POST', { id: nuevo(), fecha: '2026-01-01', importe: 1200000, apertura: 0 });
  // Pago existente sin evento: etiquetar la compra después NO muta el libro.
  const c = (await compra({ negocio: 'dialogos', estado: 'comprometida', estimado: 90000 })).item;
  const accountPay = nuevo(), socioPay = nuevo(), refund = nuevo();
  await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: accountPay, fecha: '2026-01-02', importe: 20000, pagador: 'cuenta', cuenta_id: q.id });
  await api(`gestion/compras/${c.id}/pagos`, 'POST', { id: socioPay, fecha: '2026-01-02', importe: 30000, pagador: 'socio', socio: SOCIO.email });
  let latest = (await api(`gestion/compras/${c.id}`)).item;
  latest = (await api(`gestion/compras/${c.id}/comprar`, 'POST', { version: latest.version, real: 80000 })).item;
  latest = (await api(`gestion/compras/${c.id}`, 'PATCH', { version: latest.version, evento_id: evento.id })).item;
  await api(`gestion/compras/${c.id}/reembolsos`, 'POST', { id: refund, pago_id: socioPay, cuenta_id: q.id, fecha: '2026-01-03', importe: 10000 });
  await compra({ negocio: 'dialogos', evento_id: evento.id, estimado: 10000 });
  await compra({ negocio: 'dialogos', evento_id: evento.id, estimado: 12000, estado: 'comprometida' });
  const cancelled = (await compra({ negocio: 'dialogos', evento_id: evento.id, estimado: 8000 })).item;
  await api(`gestion/compras/${cancelled.id}`, 'PATCH', { version: cancelled.version, estado: 'cancelada' });
  await compra({ negocio: 'dialogos', estimado: 999999 });
  const conceptos = (await api('finanzas/conceptos')).conceptos;
  for (const [tipo, importe] of [['gasto', 5000], ['ingreso', 15000]]) await api('finanzas/movimientos', 'POST', {
    tipo, concepto_id: conceptos[tipo].find((r) => !r.clave).id, moneda: 'EUR', fecha: '2026-01-03', importe, evento_id: evento.id, cuenta_id: q.id,
  });
  const path = `gestion/eventos/${evento.id}/resumen`, r = await api(path);
  assert.deepEqual(r.monedas.EUR, { proyectado: 107000, realizado: 85000, pagado_proveedores: 50000, pendiente_proveedores: 42000,
    desembolsado_fondo_comun: 35000, ingresos_registrados: 15000, gastos_operativos_manuales: 5000, gastos_sin_cuenta: 0, anticipos_socios_pendientes: 20000,
    inversion_pendiente: 20000, saldo_proyectado: -92000 });
  assert.equal(r.items.length, 4); assert.equal(r.total, 4); assert.equal(r.monedas.COP.proyectado, 0);
  const ledger = (await api(`finanzas/movimientos?evento=${evento.id}`)).movimientos;
  assert.equal(ledger.length, 4); assert.equal(ledger.find((m) => m.origen_id===accountPay).evento_id, null);
  assert.equal(ledger.find((m) => m.origen_id===accountPay).evento_id_efectivo, evento.id);
  assert.equal((await api(`finanzas/resumen?evento=${evento.id}`)).financiacion.EUR.entradas, 0);
  const previewUrl = new URL(`https://admin.test/api/admin/mobile-preview/${path}`);
  const preview = await testingPreview(previewUrl, DB);
  assert.deepEqual(preview.monedas, r.monedas);
  await api(`gestion/compras/${c.id}/pagos/${accountPay}/revertir`, 'POST', { id: nuevo(), fecha: '2026-01-04', motivo: 'Corrección ficticia del pago' });
  const reversed = await api(path);
  assert.equal(reversed.monedas.EUR.desembolsado_fondo_comun, 15000); assert.equal(reversed.monedas.EUR.inversion_pendiente, 0);
  assert.equal(reversed.monedas.EUR.pagado_proveedores, 30000); assert.equal(reversed.monedas.EUR.pendiente_proveedores, 62000);
  await api(`gestion/compras/${c.id}/pagos/${refund}/revertir`, 'POST', { id: nuevo(), fecha: '2026-01-04', motivo: 'Corrección ficticia de devolución' });
  const refundReversed = await api(path);
  assert.equal(refundReversed.monedas.EUR.desembolsado_fondo_comun, 5000); assert.equal(refundReversed.monedas.EUR.anticipos_socios_pendientes, 30000);
  assert.equal(refundReversed.monedas.EUR.pagado_proveedores, 30000); assert.equal(refundReversed.monedas.EUR.realizado, 85000);
  const scoped = `finanzas/movimientos?evento=${evento.id}&tenant=${evento.tenant_id}`;
  const selected = (await api(scoped)).movimientos;
  assert.equal(selected.length, 6); // Dos manuales, pago/reembolso y sus dos reversos.
  assert.ok(selected.every((m) => m.tenant_id_efectivo===evento.tenant_id && m.tenant_name==='Cliente ficticio'));
  assert.ok(selected.filter((m) => m.origen_tipo).every((m) => m.tenant_id===null)); // Original conservado.
  const grouped = await api(`finanzas/resumen?evento=${evento.id}&tenant=${evento.tenant_id}`);
  assert.equal(grouped.desglose.EUR.compras_pagadas, 0); assert.equal(grouped.desglose.EUR.reembolsos_socios, 0);
  const csv = await (await call(`finanzas/export.csv?evento=${evento.id}&tenant=${evento.tenant_id}`)).text();
  assert.equal(csv.split('\r\n').length, 7); assert.match(csv,/Cliente ficticio/);
  const foreign = await eventoFicticio(DB,'Evento ajeno');
  assert.equal((await api(`finanzas/movimientos?evento=${evento.id}&tenant=${foreign.tenant_id}`)).movimientos.length, 0);
  assert.equal((await api(`finanzas/resumen?evento=${evento.id}&tenant=${foreign.tenant_id}`)).desglose.EUR.gastos_operativos, 0);
  assert.equal((await (await call(`finanzas/export.csv?evento=${evento.id}&tenant=${foreign.tenant_id}`)).text()).split('\r\n').length, 1);

});

async function testingPreview(url, DB) {
  const { testing } = await import('../worker/app.js');
  return (await testing.adminRouter(new Request(url), { DB, SOCIOS_EMAILS: SOCIO.email }, { waitUntil() {} }, url.pathname, url, {}, SOCIO)).json();
}

test('cobro confirmado del evento es idempotente y auditado, exige cuenta EUR y concepto ingreso operativo', async (t) => {
  const { DB, api, cuenta, compra } = await fixture(t), evento = await eventoFicticio(DB);
  const q = (await cuenta()).item, cop = (await cuenta({ moneda: 'COP' })).item;
  const conceptos = (await api('finanzas/conceptos')).conceptos;
  const body = { id: nuevo(), fecha: '2026-01-01', importe: 25000, cuenta_id: q.id, concepto_id: conceptos.ingreso.find((c) => !c.clave).id, nota: 'Cobro ficticio confirmado' };
  const path = `gestion/eventos/${evento.id}/cobros`;
  const first = await api(path, 'POST', body), repeat = await api(path, 'POST', body);
  assert.equal(first.item.id, body.id); assert.deepEqual(repeat.item, first.item);
  assert.equal(first.item.tenant_id, evento.tenant_id); assert.equal(first.item.evento_id, evento.id); assert.equal(first.item.naturaleza, 'operativo');
  assert.equal(first.item.origen_tipo, null);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM fin_movimientos WHERE id=?').bind(body.id).first()).n, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM g_auditoria WHERE accion='evento_cobro'").first()).n, 1);
  await assert.rejects(api(path, 'POST', { ...body, importe: 26000 }), error(409, 'idempotencia_conflicto'));
  const summary = await api(`gestion/eventos/${evento.id}/resumen`);
  assert.equal(summary.monedas.EUR.ingresos_registrados, 25000); assert.equal(summary.monedas.EUR.inversion_pendiente, 0);
  await assert.rejects(api(path, 'POST', { ...body, id: nuevo(), cuenta_id: cop.id }), error(400, 'evento_moneda_invalida'));
  await assert.rejects(api(path, 'POST', { ...body, id: nuevo(), cuenta_id: null }), error(400, 'cuenta_invalida'));
  await assert.rejects(api(path, 'POST', { ...body, id: nuevo(), concepto_id: conceptos.gasto[0].id }), error(400, 'concepto_invalido'));
  await assert.rejects(api(path, 'POST', { ...body, id: nuevo(), concepto_id: conceptos.ingreso.find((c) => c.clave==='g_financiacion').id }), error(400, 'concepto_de_gestion'));
  await assert.rejects(api(path, 'POST', { ...body, id: nuevo(), fecha: '2099-01-01' }), error(400, 'fecha_invalida'));
  const concurrent = { ...body, id: nuevo() };
  const raced = await Promise.all([api(path, 'POST', concurrent), api(path, 'POST', concurrent)]);
  assert.equal(raced[0].item.id, raced[1].item.id);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM fin_movimientos WHERE id=?').bind(concurrent.id).first()).n, 1);
  // Hecho en el POST tampoco cambia la huella con los timestamps del servidor.
  const id = nuevo(), done = { id, negocio: 'dialogos', evento_id: evento.id, hecho: true };
  const created = await compra(done), retry = await compra(done);
  assert.deepEqual(retry.item, created.item);
});

test('gasto manual de evento sin cuenta conserva coste pero no atribuye adelanto al fondo común', async (t) => {
  const { DB, api, cuenta } = await fixture(t), evento = await eventoFicticio(DB);
  const conceptos = (await api('finanzas/conceptos')).conceptos;
  const movimiento = await api('finanzas/movimientos', 'POST', { tipo: 'gasto', concepto_id: conceptos.gasto.find((c) => !c.clave).id,
    moneda: 'EUR', fecha: '2026-01-03', importe: 7000, evento_id: evento.id });
  const path = `gestion/eventos/${evento.id}/resumen`, initial = (await api(path)).monedas.EUR;
  assert.equal(initial.proyectado, 7000); assert.equal(initial.realizado, 7000); assert.equal(initial.gastos_sin_cuenta, 7000);
  assert.equal(initial.desembolsado_fondo_comun, 0); assert.equal(initial.inversion_pendiente, 0); assert.equal(initial.saldo_proyectado, -7000);
  const q = (await cuenta()).item;
  await api(`finanzas/movimientos/${movimiento.id}`, 'PATCH', { cuenta_id: q.id });
  const assigned = (await api(path)).monedas.EUR;
  assert.equal(assigned.proyectado, 7000); assert.equal(assigned.realizado, 7000); assert.equal(assigned.gastos_sin_cuenta, 0);
  assert.equal(assigned.desembolsado_fondo_comun, 7000); assert.equal(assigned.inversion_pendiente, 7000);
});


test('compradores solo de catálogo: rechaza texto libre en alta, edición y confirmación; conjunta no crea pagos', async(t)=>{
 const {call,api,compra,DB,contar}=await fixture(t);
 await assert.rejects(()=>compra({comprador:'Nombre inventado'}),error(400,'comprador_desconocido'));
 assert.equal(await contar('g_compras'),0);
 const c=(await compra({comprador:'Dos y Uno y Dos'})).item;
 assert.equal(c.comprador,'Dos y Uno');
 await assert.rejects(()=>call(`gestion/compras/${c.id}`,'PATCH',{version:c.version,comprador:'Otro nombre'}),error(400,'comprador_desconocido'));
 await assert.rejects(()=>call(`gestion/compras/${c.id}/comprar`,'POST',{version:c.version,real:50000,comprador:'Uno y Otro nombre'}),error(400,'comprador_desconocido'));
 assert.equal((await DB.prepare('SELECT version FROM g_compras WHERE id=?').bind(c.id).first()).version,c.version);
 const bought=(await api(`gestion/compras/${c.id}/comprar`,'POST',{version:c.version,real:50000,comprador:'Uno y Dos',proveedor:'Proveedor QA'})).item;
 assert.equal(bought.comprador,'Dos y Uno');
 assert.equal(await contar('g_compras'),1);assert.equal(await contar('g_pagos'),0);assert.equal(await contar('fin_movimientos'),0);
});
test('alias heredados solo se aceptan si resuelven a una persona activa del catálogo',async(t)=>{
 const {compra,DB,call}=await fixture(t);
 await DB.exec("UPDATE fin_socios SET nombre='Sebastián Valderrama' WHERE email='uno@velai.test'; UPDATE fin_socios SET nombre='Estiven Rojas' WHERE email='dos@velai.test';");
 const c=(await compra({comprador:'Sebas y Estiven'})).item;
 assert.equal(c.comprador,'Estiven Rojas y Sebastián Valderrama');
 await DB.exec("UPDATE fin_socios SET activo=0 WHERE email='dos@velai.test'");
 await assert.rejects(()=>call(`gestion/compras/${c.id}`,'PATCH',{version:c.version,comprador:'Estiven'}),error(400,'comprador_desconocido'));
});


test('catálogo de empresas: alta repetida sin duplicados y proveedores fuera de lista rechazados',async(t)=>{
 const {api,compra,call,contar}=await fixture(t);
 const before=await contar('g_terceros'),audits=await contar('g_auditoria');
 const id=nuevo(),one=await api('gestion/terceros','POST',{id,nombre:'Nueva empresa QA'});
 const same=await api('gestion/terceros','POST',{id:nuevo(),nombre:'NUEVA EMPRESA QA'});
 const retry=await api('gestion/terceros','POST',{id,nombre:'Nueva empresa QA'});
 assert.equal(one.item.id,same.item.id);assert.equal(retry.item.id,one.item.id);
 assert.equal(await contar('g_terceros'),before+1);assert.equal(await contar('g_auditoria'),audits+1);
 await assert.rejects(()=>compra({proveedor:'Empresa sin registrar'}),error(400,'empresa_desconocida'));
 const c=(await compra({proveedor:'nueva empresa qa',comprador:'Uno'})).item;
 assert.equal(c.proveedor,'Nueva empresa QA');
 await assert.rejects(()=>call(`gestion/compras/${c.id}`,'PATCH',{version:c.version,proveedor:'Otra inventada'}),error(400,'empresa_desconocida'));
 await assert.rejects(()=>call(`gestion/compras/${c.id}/comprar`,'POST',{version:c.version,real:50000,proveedor:'Otra inventada'}),error(400,'empresa_desconocida'));
});

// Piloto concedido al equipo: datos sintéticos, dinero y documentación locales.
const diaEquipo=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'});
async function equipoFixture(t,{saldo=200000}={}){
 const f=await fixture(t);await f.DB.prepare("INSERT INTO fin_socios(email,nombre) VALUES ('tres@velai.test','Tres')").run();
 const cuenta=(await f.cuenta({saldo_inicial:saldo,fecha_saldo:'2025-01-01',conciliada:1})).item;
 const crear=async(ps=[{email:'dos@velai.test',importe:50000}])=>(await f.api('gestion/equipo-prestamos','POST',{id:nuevo(),titulo:'Apoyo de prueba',cuenta_id:cuenta.id,importe:ps.reduce((s,p)=>s+p.importe,0),vencimiento:diaEquipo(),participantes:ps,nota:null})).item;
 const actuar=(l,accion,b={})=>f.api(`gestion/equipo-prestamos/${l.id}/${accion}`,'POST',{id:nuevo(),version:l.version,...b});
 const doc=async(l,clase)=>{const fd=new FormData();fd.set('id',nuevo());fd.set('tipo','prestamo');fd.set('objeto_id',l.id);fd.set('clase',clase);fd.set('nombre',`Evidencia ${clase}`);fd.set('archivo',new Blob([bytesDe('%PDF-1.7 '+nuevo())],{type:'application/pdf'}),'evidencia.pdf');return (await f.api('gestion/documentos','POST',fd)).item;};
 const entregar=async(l)=>{const d=await doc(l,'entrega');return (await actuar(l,'desembolso',{fecha:diaEquipo(),destino_titular:'Persona receptora',destino_referencia:'Cuenta de prueba · 1234',comprobante_id:d.id,transferencia_verificada:true})).item;};
 return {...f,cuenta,crear,actuar,doc,entregar};
}
test('equipo: guardas de socio antes de D1 para lectura y todas las mutaciones',async t=>{
 const f=await fixture(t),db=f.env.DB;f.env.DB={prepare(){assert.fail('no tocar DB');},batch(){assert.fail('no tocar DB');}};
 for(const [path,method]of [['equipo-prestamos','GET'],['equipo-prestamos','POST'],...['aprobar','desembolso','devoluciones','cancelar'].map(a=>[`equipo-prestamos/${nuevo()}/${a}`,'POST'])])await assert.rejects(f.api(`gestion/${path}`,method,method==='POST'?{}:undefined,{role:'cliente',tenantId:'otro',email:'cliente@test.es'}),error(403,'not_authorized'));
 f.env.DB=db;
});
test('equipo: grupo de 1000 EUR respeta 500 por persona, entrega por transferencia y libro separado',async t=>{
 const f=await equipoFixture(t),l=await f.crear([{email:'dos@velai.test',importe:50000},{email:'tres@velai.test',importe:50000}]);
 assert.equal((await f.movimientos()).length,0);
 const a=(await f.actuar(l,'aprobar')).item;assert.equal(a.estado,'aprobado');assert.equal((await f.movimientos()).length,0);
 await assert.rejects(f.actuar(a,'desembolso',{fecha:diaEquipo()}),error(400,'equipo_transferencia_no_verificada'));
 const delivered=await f.entregar(a);assert.equal(delivered.estado,'vigente');
 const moves=await f.movimientos();assert.equal(moves.length,1);assert.equal(moves[0].equipo_prestamo_id,l.id);assert.equal(moves[0].tipo,'egreso');
 const fondos=await f.api('gestion/resumen?moneda=EUR');assert.equal(fondos.totales.saldo,100000);
 const libro=await f.legado();assert.equal(libro.monedas.EUR.gastos,0);assert.equal(libro.monedas.EUR.ingresos,0);assert.equal(libro.financiacion.EUR.entradas,0);assert.equal(libro.acumulado.EUR.prestamos_equipo_entregados,100000);
});
test('equipo: autoaprobación, miembros inactivos, reparto incoherente y exceso individual se rechazan',async t=>{
 const f=await equipoFixture(t),l=await f.crear([{email:SOCIO.email,importe:10000},{email:'dos@velai.test',importe:10000}]);
 await assert.rejects(f.actuar(l,'aprobar'),error(409,'equipo_autoaprobacion'));
 await assert.rejects(f.crear([{email:'dos@velai.test',importe:100001}]),error(400,'equipo_limite_persona'));
 await f.DB.prepare("UPDATE fin_socios SET activo=0 WHERE email='dos@velai.test'").run();
 await assert.rejects(f.crear(),error(409,'equipo_participantes_invalidos'));
});
test('equipo: aprobaciones simultáneas suman la exposición por persona y reservan liquidez',async t=>{
 const f=await equipoFixture(t),a=await f.crear([{email:'dos@velai.test',importe:60000}]),b=await f.crear([{email:'dos@velai.test',importe:60000}]);
 const results=await Promise.allSettled([f.actuar(a,'aprobar'),f.actuar(b,'aprobar')]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.code==='equipo_limite_persona').length,1);
 assert.equal((await f.api('gestion/equipo-prestamos')).capacidad.disponible,140000);assert.equal((await f.movimientos()).length,0);
});
test('equipo: protege compras comprometidas y vuelve a comprobar el saldo al entregar',async t=>{
 const f=await equipoFixture(t,{saldo:60000});await f.compra({moneda:'EUR',estimado:20000,estado:'comprometida'});
 const l=await f.crear();await assert.rejects(f.actuar(l,'aprobar'),error(409,'equipo_sin_liquidez'));
 const f2=await equipoFixture(t,{saldo:60000}),l2=await f2.crear(),a=(await f2.actuar(l2,'aprobar')).item;
 await f2.compra({moneda:'EUR',estimado:20000,estado:'comprometida'});
 await assert.rejects(f2.entregar(a),error(409,'equipo_sin_liquidez'));assert.equal((await f2.movimientos()).length,0);
});
test('equipo: reserva de cuotas del crédito recibido queda protegida',async t=>{
 const f=await equipoFixture(t,{saldo:0});const p=(await f.prestamo(f.cuenta.id,{principal:100000,apertura:0,cuota:10000,meses:10,reserva_cuotas:10,tin_bp:0,tae_bp:0})).item;
 await f.api(`gestion/prestamos/${p.id}/desembolso`,'POST',{id:nuevo(),fecha:diaEquipo(),importe:100000,apertura:0});
 const l=await f.crear();await assert.rejects(f.actuar(l,'aprobar'),error(409,'equipo_sin_liquidez'));
 assert.equal((await f.api('gestion/equipo-prestamos')).capacidad.reserva,100000);
});
test('equipo: devolución requiere comprobante propio, revisión y persona; no reutiliza evidencia',async t=>{
 const f=await equipoFixture(t),l=await f.crear(),a=(await f.actuar(l,'aprobar')).item,loan=await f.entregar(a);
 const comprobante=await f.doc(loan,'devolucion');
 assert.equal((await f.api(`gestion/equipo-prestamos/${l.id}`)).item.devuelto,0);
 const b={id:nuevo(),version:loan.version,fecha:diaEquipo(),importe:10000,participante_email:'dos@velai.test',comprobante_id:comprobante.id,verificado:true};
 const path=`gestion/equipo-prestamos/${loan.id}/devoluciones`;
 await assert.rejects(f.api(path,'POST',{...b,verificado:false}),error(400,'equipo_transferencia_no_verificada'));
 const returned=await f.api(path,'POST',b);assert.equal(returned.item.pendiente,40000);
 assert.equal((await f.api(path,'POST',b)).item.devuelto,10000);assert.equal((await f.movimientos()).length,2);
 await assert.rejects(f.api(path,'POST',{...b,id:nuevo(),version:returned.item.version}),error(409,'equipo_comprobante_usado'));
 assert.equal((await f.movimientos()).length,2);assert.equal((await f.api('gestion/resumen?moneda=EUR')).totales.saldo,160000);
 const libro=await f.legado();assert.equal(libro.monedas.EUR.ingresos,0);assert.equal(libro.financiacion.EUR.entradas,0);assert.equal(libro.acumulado.EUR.prestamos_equipo_recuperados,10000);
});
test('equipo: una devolución concurrente no sobrepaga ni duplica caja y entrega es idempotente',async t=>{
 const f=await equipoFixture(t),a=(await f.actuar(await f.crear(),'aprobar')).item,d=await f.doc(a,'entrega');
 const b={id:nuevo(),version:a.version,fecha:diaEquipo(),destino_titular:'Persona Dos',destino_referencia:'Cuenta prueba',comprobante_id:d.id,transferencia_verificada:true},path=`gestion/equipo-prestamos/${a.id}/desembolso`;
 const loan=(await f.api(path,'POST',b)).item;await f.api(path,'POST',b);assert.equal((await f.movimientos()).length,1);
 const docs=await Promise.all([f.doc(loan,'devolucion'),f.doc(loan,'devolucion')]);
 const results=await Promise.allSettled(docs.map(doc=>f.actuar(loan,'devoluciones',{fecha:diaEquipo(),importe:40000,participante_email:'dos@velai.test',comprobante_id:doc.id,verificado:true})));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await f.api(`gestion/equipo-prestamos/${loan.id}`)).item.devuelto,40000);assert.equal((await f.movimientos()).length,2);
});
test('equipo: límite de 1000 EUR por persona: 1000 válido, 1000,01 rechazado y exposición acumulada',async t=>{
 const f=await equipoFixture(t),a=(await f.actuar(await f.crear([{email:'dos@velai.test',importe:100000}]),'aprobar')).item;
 assert.equal(a.estado,'aprobado');
 await assert.rejects(f.crear([{email:'dos@velai.test',importe:100001}]),error(400,'equipo_limite_persona'));
 const extra=await f.crear([{email:'dos@velai.test',importe:1}]);
 await assert.rejects(f.actuar(extra,'aprobar'),error(409,'equipo_limite_persona'));
 // El CHECK de la tabla recreada por 0064 también protege frente a escrituras directas.
 await assert.rejects(f.DB.prepare('INSERT INTO g_equipo_participantes(prestamo_id,email,importe) VALUES (?,?,?)').bind(extra.id,'tres@velai.test',100001).run(),/CHECK|constraint/i);
 // La autoaprobación sigue prohibida con el nuevo límite.
 const propio=await f.crear([{email:SOCIO.email,importe:100000}]);await assert.rejects(f.actuar(propio,'aprobar'),error(409,'equipo_autoaprobacion'));
});
// Regularización histórica: datos sintéticos; fechas futuras fijas solo para el vencimiento.
const VENCE='2099-03-31',CARGO='2099-04-01';
const historico=(f,extra={})=>f.api('gestion/equipo-prestamos/historicos','POST',{id:nuevo(),titulo:'Regularización de prueba',cuenta_id:f.cuenta.id,importe:90000,vencimiento:VENCE,participantes:[{email:'dos@velai.test',importe:90000}],nota:'Nota ficticia',deudor_declarado:'Deudor ficticio',destinatario:'Destinatario ficticio',motivo_excepcion:'Motivo ficticio',...extra});
async function confirmar(f,l,extra={}){const d=await f.doc(l,'entrega');return f.actuar(l,'historico/confirmar',{fecha:diaEquipo(),destino_titular:'Titular ficticio',destino_referencia:'Cuenta ficticia · 0000',comprobante_id:d.id,comprobante_revisado:true,ya_ejecutada:true,...extra});}
test('equipo histórico: el borrador no mueve dinero ni se aprueba ni se desembolsa por la vía normal',async t=>{
 const f=await equipoFixture(t),antes=(await f.api('gestion/equipo-prestamos')).capacidad.disponible,{item:l}=await historico(f);
 assert.equal(l.estado,'borrador_historico');assert.equal(l.aprobado_por,null);assert.equal(l.historico.ratificacion,'pendiente');
 assert.equal((await f.movimientos()).length,0);
 const lista=await f.api('gestion/equipo-prestamos');assert.equal(lista.capacidad.disponible,antes);assert.equal(lista.resumen.pendiente,0);assert.equal(lista.resumen.solicitudes,0);assert.equal(lista.resumen.historicos.borradores,1);
 await assert.rejects(f.actuar(l,'aprobar'),error(409,'equipo_historico_ruta_propia'));
 await assert.rejects(f.actuar(l,'desembolso',{fecha:diaEquipo()}),error(409,'equipo_historico_ruta_propia'));
 await assert.rejects(f.DB.prepare("UPDATE g_equipo_prestamos SET estado='aprobado',aprobado_por='uno@velai.test',version=version+1 WHERE id=?").bind(l.id).run(),/equipo_estado_invalido/);
 await assert.rejects(f.DB.prepare("UPDATE g_equipo_prestamos SET estado='vigente',version=version+1 WHERE id=?").bind(l.id).run(),/equipo_historico_incompleto|equipo_historico_invalido/);
 // Faltan campos del alta: no se inventa deudor, destinatario, motivo ni notas.
 for(const campo of ['deudor_declarado','destinatario','motivo_excepcion','nota'])await assert.rejects(historico(f,{[campo]:''}),e=>e.status===400);
 assert.equal((await f.api(`gestion/equipo-prestamos/${l.id}/cancelar`,'POST',{id:nuevo(),version:l.version,motivo:'Borrador erróneo'})).item.estado,'cancelado');
});
test('equipo histórico: confirmación exige comprobante real, fecha no futura y verificación; registra una salida única',async t=>{
 const f=await equipoFixture(t),{item:l}=await historico(f);
 await assert.rejects(f.actuar(l,'historico/confirmar',{fecha:diaEquipo(),destino_titular:'T',destino_referencia:'R',comprobante_id:nuevo(),comprobante_revisado:true,ya_ejecutada:true}),error(400,'equipo_comprobante_requerido'));
 await assert.rejects(confirmar(f,l,{comprobante_revisado:false}),error(400,'equipo_historico_confirmacion_requerida'));
 await assert.rejects(confirmar(f,l,{ya_ejecutada:undefined}),error(400,'equipo_historico_confirmacion_requerida'));
 await assert.rejects(confirmar(f,l,{fecha:'2099-01-01'}),error(400,'fecha_invalida'));
 await assert.rejects(confirmar(f,l,{destino_titular:''}),error(400,'equipo_destino_requerido'));
 assert.equal((await f.movimientos()).length,0);
 const d=await f.doc(l,'entrega'),body={id:nuevo(),version:l.version,fecha:diaEquipo(),destino_titular:'Titular ficticio',destino_referencia:'Cuenta ficticia · 0000',comprobante_id:d.id,comprobante_revisado:true,ya_ejecutada:true},path=`gestion/equipo-prestamos/${l.id}/historico/confirmar`;
 const hecho=(await f.api(path,'POST',body)).item;
 assert.equal(hecho.estado,'vigente');assert.equal(hecho.aprobado_por,null);assert.equal(hecho.historico.ratificacion,'pendiente');assert.equal(hecho.historico.ratificado_por,null);
 assert.ok(hecho.historico.desvios.includes('sin_aprobacion_independiente'));assert.ok(hecho.historico.desvios.includes('plazo_superior_a_un_mes'));
 const moves=await f.movimientos();assert.equal(moves.length,1);assert.equal(moves[0].tipo,'egreso');assert.equal(moves[0].importe,90000);assert.equal(moves[0].equipo_prestamo_id,l.id);assert.match(moves[0].nota,/^Registro histórico pendiente de ratificación/);
 // Idempotencia: mismo id repetido no duplica; otro id no puede volver a entregar.
 assert.equal((await f.api(path,'POST',body)).item.estado,'vigente');assert.equal((await f.movimientos()).length,1);
 await assert.rejects(f.api(path,'POST',{...body,id:nuevo(),version:hecho.version}),error(409,'equipo_estado_invalido'));
 await assert.rejects(f.api(path,'POST',{...body,fecha:'2025-02-01'}),error(409,'idempotencia_conflicto'));
 assert.equal((await f.movimientos()).length,1);
 // Sin reverso no se cancela el débito histórico, ni por la API ni por SQL directo.
 await assert.rejects(f.actuar(hecho,'cancelar',{motivo:'No procede'}),error(409,'equipo_reverso_requerido'));
 await assert.rejects(f.DB.prepare("UPDATE g_equipo_prestamos SET estado='cancelado',version=version+1 WHERE id=?").bind(l.id).run(),/equipo_reverso_requerido/);
 await assert.rejects(f.DB.prepare("INSERT INTO fin_movimientos(id,tipo,concepto_id,fecha,moneda,importe,created_by,created_at,naturaleza,signo,origen_tipo,origen_id,cuenta_id,equipo_prestamo_id) SELECT ?,tipo,concepto_id,fecha,moneda,importe,created_by,created_at,naturaleza,signo,origen_tipo,?,cuenta_id,equipo_prestamo_id FROM fin_movimientos WHERE equipo_prestamo_id=?").bind(nuevo(),nuevo(),l.id).run(),/UNIQUE|constraint/i);
 // Libro: principal concedido, ni gasto ni ingreso ni financiación recibida; cuenta a cobrar única.
 const libro=await f.legado();assert.equal(libro.monedas.EUR.gastos,0);assert.equal(libro.monedas.EUR.ingresos,0);assert.equal(libro.financiacion.EUR.entradas,0);assert.equal(libro.acumulado.EUR.prestamos_equipo_entregados,90000);
 const lista=await f.api('gestion/equipo-prestamos');assert.equal(lista.resumen.pendiente,90000);assert.equal(lista.resumen.historicos.pendiente,90000);assert.equal(lista.resumen.historicos.pendiente_ratificacion,1);
 // La devolución sigue su camino normal y no fabrica una ratificación.
 const dev=await f.doc(hecho,'devolucion'),pagado=(await f.actuar(hecho,'devoluciones',{fecha:diaEquipo(),importe:90000,participante_email:'dos@velai.test',comprobante_id:dev.id,verificado:true})).item;
 assert.equal(pagado.estado,'devuelto');assert.equal(pagado.historico.ratificacion,'pendiente');
});
test('equipo histórico: desvíos de la política solo en la vía histórica y exposición ≤ 1000 por persona',async t=>{
 const f=await equipoFixture(t,{saldo:10000}),{item:l}=await historico(f);
 // Una solicitud normal por el mismo importe sigue sujeta a liquidez y a plazo de un mes.
 const normal=await f.crear([{email:'tres@velai.test',importe:90000}]);await assert.rejects(f.actuar(normal,'aprobar'),error(409,'equipo_sin_liquidez'));
 const hecho=(await confirmar(f,l)).item;assert.ok(hecho.historico.desvios.includes('liquidez_insuficiente'));assert.equal(hecho.estado,'vigente');
 // La exposición histórica ya cuenta: la misma persona no puede acumular más de 1000.
 const g=await equipoFixture(t),previo=(await g.actuar(await g.crear([{email:'dos@velai.test',importe:50000}]),'aprobar')).item,{item:h2}=await historico(g);
 await assert.rejects(confirmar(g,h2),error(409,'equipo_limite_persona'));assert.equal((await g.movimientos()).length,0);assert.equal(previo.estado,'aprobado');
 await assert.rejects(historico(g,{importe:100001,participantes:[{email:'dos@velai.test',importe:100001}]}),error(400,'equipo_limite_persona'));
 // Participante inactivo: no se confirma.
 const h3=(await historico(g,{participantes:[{email:'tres@velai.test',importe:90000}]})).item;await g.DB.prepare("UPDATE fin_socios SET activo=0 WHERE email='tres@velai.test'").run();
 await assert.rejects(confirmar(g,h3),error(409,'equipo_participantes_invalidos'));
});
test('equipo histórico: cuota del crédito recibido se desglosa sin tocar su reserva ni sumar el principal dos veces',async t=>{
 const f=await equipoFixture(t,{saldo:0}),credito=(await f.prestamo(f.cuenta.id,{principal:529584,apertura:0,cuota:88264,meses:6,reserva_cuotas:6,tin_bp:0,tae_bp:0})).item;
 await f.api(`gestion/prestamos/${credito.id}/desembolso`,'POST',{id:nuevo(),fecha:diaEquipo(),importe:529584,apertura:0});
 const reservaAntes=(await f.api('gestion/equipo-prestamos')).capacidad.reserva,ref={id:credito.id,cuota:6,importe_cuota:88264,importe_adicional:1736,fecha_cuota_proyectada:CARGO};
 await assert.rejects(historico(f,{credito:{...ref,importe_cuota:90000,importe_adicional:0}}),error(400,'equipo_desglose_invalido'));
 await assert.rejects(historico(f,{credito:{...ref,importe_adicional:1000}}),error(400,'equipo_desglose_invalido'));
 await assert.rejects(historico(f,{credito:{...ref,cuota:7}}),error(400,'equipo_cuota_invalida'));
 await assert.rejects(historico(f,{vencimiento:CARGO,credito:ref}),error(400,'equipo_historico_plazo_invalido'));
 const otra=(await f.api('gestion/cuentas','POST',{id:nuevo(),nombre:'Otra cuenta ficticia',moneda:'EUR',saldo_inicial:0})).item;await assert.rejects(historico(f,{cuenta_id:otra.id,credito:ref}),error(400,'equipo_credito_invalido'));
 const {item:l}=await historico(f,{credito:ref}),hecho=(await confirmar(f,l)).item;
 assert.equal(hecho.historico.credito.fecha_confirmada,false);assert.ok(hecho.historico.desvios.includes('fondos_de_cuota_prestados'));
 assert.equal(hecho.historico.reserva_prestada,88264);assert.equal(hecho.historico.resto_libre,1736);assert.equal(hecho.pendiente,90000);
 const lista=await f.api('gestion/equipo-prestamos');assert.equal(lista.capacidad.reserva,reservaAntes);assert.equal(lista.resumen.pendiente,90000);assert.equal(lista.resumen.historicos.reserva_prestada+lista.resumen.historicos.resto_libre,lista.resumen.historicos.pendiente);
 // El crédito recibido no cambia: ni pagos ni principal ni calendario.
 assert.equal((await f.api(`gestion/prestamos/${credito.id}`)).item.principal,529584);assert.equal(await f.contar('g_pagos',"objeto_tipo='prestamo'"),0);
 const dev=await f.doc(hecho,'devolucion'),parcial=(await f.actuar(hecho,'devoluciones',{fecha:diaEquipo(),importe:1736,participante_email:'dos@velai.test',comprobante_id:dev.id,verificado:true})).item;
 assert.equal(parcial.historico.resto_libre,0);assert.equal(parcial.historico.reserva_prestada,88264);assert.equal(parcial.pendiente,88264);
});

test('migración 0064 conserva préstamos con devoluciones, documentos, movimientos y claves foráneas',async t=>{
 const f=await fixture(t,{through:'0063'}),cuenta=(await f.cuenta({saldo_inicial:200000,fecha_saldo:'2025-01-01',conciliada:1})).item;
 const solicitud=async importe=>(await f.api('gestion/equipo-prestamos','POST',{id:nuevo(),titulo:'Préstamo ficticio previo',cuenta_id:cuenta.id,importe,vencimiento:diaEquipo(),participantes:[{email:'dos@velai.test',importe}],nota:null})).item;
 const operar=(l,accion,body={})=>f.api(`gestion/equipo-prestamos/${l.id}/${accion}`,'POST',{id:nuevo(),version:l.version,...body});
 const adjuntar=async(l,clase)=>{const fd=new FormData();fd.set('id',nuevo());fd.set('tipo','prestamo');fd.set('objeto_id',l.id);fd.set('clase',clase);fd.set('nombre',`Justificante ${clase}`);fd.set('archivo',new Blob([bytesDe('%PDF-1.7 '+nuevo())],{type:'application/pdf'}),'prueba.pdf');return(await f.api('gestion/documentos','POST',fd)).item;};
 const aprobado=(await operar(await solicitud(50000),'aprobar')).item,entrega=await adjuntar(aprobado,'entrega');
 const vigente=(await operar(aprobado,'desembolso',{fecha:diaEquipo(),destino_titular:'Persona Dos',destino_referencia:'Cuenta ficticia',comprobante_id:entrega.id,transferencia_verificada:true})).item;
 const devolucion=await adjuntar(vigente,'devolucion');await operar(vigente,'devoluciones',{fecha:diaEquipo(),importe:10000,participante_email:'dos@velai.test',comprobante_id:devolucion.id,verificado:true});
 const tablas=['g_equipo_prestamos','g_equipo_participantes','g_equipo_devoluciones','g_documentos','fin_movimientos','g_auditoria'];
 const snapshot=async()=>Promise.all(tablas.map(async tabla=>(await f.DB.prepare(`SELECT * FROM ${tabla} ORDER BY rowid`).all()).results));
 const antes=await snapshot(),migracion=await readFile(new URL('../migrations/0064_prestamos_equipo_1000_historico.sql',import.meta.url),'utf8');
 await f.DB.exec(`BEGIN;\n${migracion}\nCOMMIT;`);
 assert.deepEqual(await snapshot(),antes);
 assert.deepEqual((await f.DB.prepare('PRAGMA foreign_key_check').all()).results,[]);
 assert.equal((await f.DB.prepare('PRAGMA integrity_check').first()).integrity_check,'ok');
 assert.equal((await f.DB.prepare('SELECT pendiente FROM g_equipo_exposicion WHERE prestamo_id=?').bind(vigente.id).first()).pendiente,40000);
 assert.equal((await operar(await solicitud(60000),'aprobar')).item.estado,'aprobado');
 await assert.rejects(operar(await solicitud(1),'aprobar'),error(409,'equipo_limite_persona'));
});

test('fichas de terceros: alta y edición explícitas, roles, contacto privado y duplicados sin sobreescribir',async(t)=>{
 const {api,call,contar}=await fixture(t);
 const auditCount=await contar('g_auditoria');
 const id=nuevo();
 const ficha={id,nombre:'Tercero de demostración',rol:'cliente',nif:'QA-0123',direccion:'Domicilio ficticio 12',contacto_nombre:'Persona de ejemplo',contacto_telefono:'+34 000 000 000'};
 const {item}=await api('gestion/terceros','POST',ficha);
 assert.deepEqual(item,{...ficha,nif:'QA0123',version:1});
 assert.deepEqual((await api('gestion/terceros','POST',ficha)).item,item);
 assert.deepEqual((await api('gestion/terceros','POST',{id:nuevo(),nombre:ficha.nombre})).item,item);
 await assert.rejects(call('gestion/terceros','POST',{...ficha,id:nuevo(),rol:'proveedor'}),error(409,'empresa_ya_en_catalogo'));
 await assert.rejects(call('gestion/terceros','POST',{...ficha,id:nuevo(),nombre:'Duplicada de demostración'}),error(409,'empresa_nif_duplicado'));
 assert.equal(await contar('g_auditoria'),auditCount+1);
 const changed=(await api(`gestion/terceros/${id}`,'PATCH',{version:1,rol:'ambos',contacto_telefono:null})).item;
 assert.equal(changed.rol,'ambos');
 assert.equal(changed.contacto_telefono,null);
 assert.equal(changed.contacto_nombre,ficha.contacto_nombre);
 assert.equal(changed.version,2);
 await assert.rejects(call(`gestion/terceros/${id}`,'PATCH',{version:1,rol:'proveedor'}),error(409,'version_conflicto'));
 const {items}=await api('gestion/terceros');
 assert.equal(items.find(i=>i.nombre==='Proveedor ejemplo').rol,'sin_clasificar');
 assert.deepEqual(items.find(i=>i.id===id),changed);
 assert.equal(await contar('g_auditoria'),auditCount+2);
});
