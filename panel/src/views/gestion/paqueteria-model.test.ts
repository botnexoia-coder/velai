import {describe,it,expect} from 'vitest';
import {agrupar,centimos,clienteInforme,lineasFactura,resumenJornadas,type Jornada} from './paqueteria-model';
const jornada=(extra:Partial<Jornada>={}):Jornada=>({id:'ficticia',fecha:'2026-03-05',tercero_id:'cliente-qa',empresa:'Cliente QA',empresa_clave:'id:cliente-qa',conductor_id:null,conductor:'Conductor QA',conductor_clave:'nombre:conductor qa',ruta:'Zona QA',modalidad:'jornada',tarifa:10000,paquetes:null,generado:10000,facturado:3000,cobrado:null,coste:4000,pagado:2000,nota:'Privada',archivada:0,version:1,...extra});
describe('paqueteria',()=>{
 it('suma cantidades conocidas, no convierte desconocidas en cero ni cuenta archivadas',()=>{
 const rows=[jornada(),jornada({id:'2',generado:15000,facturado:0,cobrado:0,coste:3000,pagado:0}),jornada({id:'3',generado:null,coste:null,pagado:null}),jornada({id:'4',generado:99999,archivada:1})];
 const s=resumenJornadas(rows);expect(s.jornadas).toBe(3);expect(s.generado).toEqual({known:25000,unknown:1});expect(s.cobrado).toEqual({known:0,unknown:2});expect(s.pendiente).toEqual({known:5000,unknown:1});expect(s.margen).toEqual({known:18000,unknown:1});
 });
 it('informe cliente proyecta sólo su grupo y campos públicos, excluye archivo',()=>{
 const rows=[jornada(),jornada({id:'otro',empresa:'OTRA EMPRESA',empresa_clave:'nombre:otra'}),jornada({id:'archivada',archivada:1}),jornada({id:'4',empresa:'Cliente QA',empresa_clave:'id:otro-cliente'})];
 expect(agrupar(rows,'empresa')).toHaveLength(3);const x=clienteInforme(rows,'id:cliente-qa');
 expect(x?.filas).toEqual([{fecha:'2026-03-05',ruta:'Zona QA',modalidad:'jornada',tarifa:10000,paquetes:null,generado:10000,facturado:3000,cobrado:null}]);expect(JSON.stringify(x)).not.toMatch(/Privada|Conductor QA|coste|pagado|OTRA EMPRESA/);
 expect(clienteInforme(rows,'desconocido')).toBeNull();
 });
 it('céntimos exactos y formatos ambiguos rechazados',()=>{
 expect(centimos('7,05')).toBe(705);expect(centimos('0')).toBe(0);expect(centimos('')).toBeNull();expect(centimos('12.3')).toBe(1230);for(const v of ['1.234,56','1e3','1.235','-1','10000001'])expect(()=>centimos(v)).toThrow();
 });
});

it('propuesta agrupa días o paquetes por tarifa sin duplicar registros facturados ni clientes',()=>{
 const rows=[
  jornada({id:'1',fecha:'2026-03-01',facturado:0,tarifa:10000,generado:10000}),
  jornada({id:'2',fecha:'2026-03-03',facturado:0,tarifa:10000,generado:10000}),
  jornada({id:'3',fecha:'2026-03-04',facturado:0,tarifa:13000,generado:13000}),
  jornada({id:'4',fecha:'2026-03-05',modalidad:'paquete',tarifa:135,paquetes:150,generado:20250,facturado:0}),
  jornada({id:'5',fecha:'2026-03-06',modalidad:'paquete',tarifa:135,paquetes:200,generado:27000,facturado:0}),
  jornada({id:'6',facturado:100}),
  jornada({id:'7',facturado:0,empresa_clave:'id:otro'})
 ];
 const p=lineasFactura(rows,'id:cliente-qa');expect(p?.lineas.map(l=>[l.cantidad,l.tarifa,l.total])).toEqual([[2,10000,20000],[1,13000,13000],[350,135,47250]]);expect(p?.excluidas).toBe(1);expect(p?.total).toBe(80250);
});
it('separa reserva del facturado y no propone dos veces una jornada reservada',()=>{
 const rows=[jornada({id:'1',facturado:0,borrador_factura_id:'borrador'}),jornada({id:'2',facturado:0})];const s=resumenJornadas(rows);expect(s.facturado.known).toBe(0);expect(s.porFacturar.known).toBe(20000);expect(s.reservado.known).toBe(10000);expect(s.sinBorrador.known).toBe(10000);expect(lineasFactura(rows,'id:cliente-qa')?.total).toBe(10000);
});
it('por cobrar se calcula sobre facturado, no generado ni reservado; desconocido sigue desconocido',()=>{
 const s=resumenJornadas([jornada({id:'1',facturado:10000,cobrado:2000}),jornada({id:'2',facturado:5000,cobrado:null}),jornada({id:'3',facturado:0,cobrado:0,borrador_factura_id:'borrador'})]);expect(s.porCobrar).toEqual({known:8000,unknown:1});expect(s.facturado.known).toBe(15000);
});
