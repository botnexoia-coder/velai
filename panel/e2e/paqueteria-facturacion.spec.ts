import {test,expect} from '@playwright/test';
import {dirname,extname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {finanzasFixture} from '../../test/helpers/finanzas-fixture.js';
test.use({locale:'es-ES',timezoneId:'Europe/Madrid'});
test('facturación de paquetería: selección real, anexo y cancelación reservada',async({page})=>{
 const entidad=crypto.randomUUID(),f=await finanzasFixture({emisorPaqueteria:entidad});
 try{
 const cliente=crypto.randomUUID(),otro=crypto.randomUUID();
 await f.DB.prepare('INSERT INTO g_entidades(id,nombre,tipo,estado,nif,direccion,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(entidad,'Emisor ficticio QA','sociedad','activa','QA001','Domicilio QA','qa','2026-03-01','2026-03-01').run();
 const send=async(path:string,body:unknown)=>f.request(new Request('https://panel.test/api/admin/gestion/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}));
 expect((await send('terceros',{id:cliente,nombre:'Cliente ficticio rutas',rol:'cliente'})).status).toBe(201);
 expect((await send('terceros',{id:otro,nombre:'Cliente distinto QA',rol:'cliente'})).status).toBe(201);
 const ids=[];for(const [fecha,tarifa,modalidad,paquetes,tercero_id,facturado] of [['2026-03-05',12000,'jornada',null,cliente,0],['2026-03-06',12000,'jornada',null,cliente,0],['2026-03-07',130,'paquete',100,cliente,0],['2026-03-08',10000,'jornada',null,cliente,10000],['2026-03-09',14000,'jornada',null,otro,0]] as const){const id=crypto.randomUUID();ids.push(id);expect((await send('paqueteria',{id,fecha,tercero_id,conductor:'Conductor privado QA',ruta:'Ruta QA '+fecha,modalidad,tarifa,paquetes,facturado,cobrado:0,coste:4000,pagado:0,nota:'Nota interna QA'})).status).toBe(201)}
 const dist=join(dirname(fileURLToPath(import.meta.url)),'..','dist');
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());if(url.origin!=='https://panel.test')return route.abort();
  if(url.pathname.startsWith('/api/admin/')){const response=await f.request(new Request(req.url(),{method:req.method(),headers:req.headers(),body:req.postData()||undefined}));return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});}
  const rel=/^\/(assets|formatos)\//.test(url.pathname)?url.pathname.slice(1):'index.html';return route.fulfill({path:join(dist,rel),contentType:({'.js':'application/javascript','.css':'text/css','.html':'text/html','.png':'image/png'} as Record<string,string>)[extname(rel)]});
 });
 await page.goto('/facturacion');await expect(page.getByRole('heading',{name:'Facturación',exact:true})).toBeVisible();
 await page.getByRole('combobox',{name:'Emisor',exact:true}).selectOption(entidad);
 await page.getByRole('button',{name:'Borrador de paquetería',exact:true}).click();const modal=page.getByRole('dialog',{name:'Borrador de paquetería'});
 await modal.getByRole('combobox',{name:'Empresa / cliente fiscal'}).selectOption(cliente);await modal.getByLabel('Desde',{exact:true}).fill('2026-03-01');await modal.getByLabel('Hasta',{exact:true}).fill('2026-03-31');
 await expect(modal.getByText('Facturada · pendiente de cobro')).toBeVisible();await expect(modal.getByLabel('Elegir 2026-03-08 Ruta QA 2026-03-08')).toBeDisabled();await expect(modal.getByText('Ruta QA 2026-03-09')).toHaveCount(0);
 await modal.getByRole('button',{name:'Seleccionar pendientes (máx. 100)'}).click();await expect(modal.getByText('3 seleccionadas')).toBeVisible();await expect(modal.getByLabel('Incluir detalle de rutas (anexo separado)')).toBeChecked();
 await modal.getByRole('button',{name:'Comprobar y previsualizar'}).click();await expect(modal.getByText('Total provisional:',{exact:false})).toContainText('370');
 const guardar=modal.getByRole('button',{name:'Guardar borrador y reservar jornadas'});await expect(guardar).toBeDisabled();await modal.getByLabel('Confirmo que los servicios se prestaron y no se incluyeron en otras facturas.').check();await expect(guardar).toBeDisabled();await modal.getByLabel('Confirmo que estas tarifas son base sin IVA. Si incluyen impuesto o no lo sé, no guardo todavía.').check();await guardar.click();await expect(modal).toHaveCount(0);
 const invoice=page.getByRole('dialog',{name:'Detalle de factura'});await expect(invoice.getByText(/Borrador de paquetería reservado/)).toBeVisible();await expect(invoice.getByRole('button',{name:'Emitir factura definitiva'})).toHaveCount(0);
 await invoice.getByRole('button',{name:'Ver / imprimir anexo de rutas'}).click();const doc=page.getByRole('article',{name:'Anexo de rutas para imprimir'});await expect(doc).toContainText('Ruta QA 2026-03-05');await expect(doc).not.toContainText('Conductor privado QA');await expect(doc).not.toContainText('Nota interna QA');await expect(doc).not.toContainText('Ruta QA 2026-03-08');await expect(doc).not.toContainText('Cliente distinto QA');
 await page.emulateMedia({media:'print'});await expect(doc).toBeVisible();await expect(page.getByRole('heading',{name:'Facturación',exact:true})).not.toBeVisible();await page.pdf({path:test.info().outputPath('anexo-sintetico.pdf'),printBackground:true,preferCSSPageSize:true});await page.emulateMedia({media:'screen'});
 await page.getByRole('dialog',{name:'Anexo de rutas del borrador'}).getByRole('button',{name:'Cerrar'}).click();
 const saved=await f.DB.prepare('SELECT id,numero,base,iva,estado FROM g_facturas').first();expect(saved).toMatchObject({numero:null,base:37000,iva:0,estado:'borrador'});
 await invoice.getByRole('button',{name:'Cancelar borrador y liberar jornadas'}).click();const cancel=page.getByRole('dialog',{name:'Cancelar borrador de paquetería'});await cancel.getByLabel('Motivo',{exact:true}).fill('Selección de prueba a corregir');await cancel.getByLabel('Confirmo que este borrador no se emitió y deseo liberar las jornadas.').check();await cancel.getByRole('button',{name:'Cancelar y liberar jornadas'}).click();await expect(invoice.getByText(/Borrador cancelado. Las jornadas se liberaron/)).toBeVisible();
 expect(await f.DB.prepare('SELECT count(*) n FROM g_paqueteria_factura_fuentes WHERE released_at IS NULL').first()).toEqual({n:0});expect(await f.DB.prepare('SELECT count(*) n FROM g_facturas').first()).toEqual({n:1});
 }finally{await f.close();}
});
