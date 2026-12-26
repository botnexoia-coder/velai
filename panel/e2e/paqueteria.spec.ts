import {test,expect} from '@playwright/test';
import {dirname,extname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {finanzasFixture} from '../../test/helpers/finanzas-fixture.js';
test.use({locale:'es-ES',timezoneId:'Europe/Madrid'});
test('paquetería: vista mensual, alta y edición real SQLite, cliente aislado e impresión sin coste',async({page})=>{
 const f=await finanzasFixture();
 try{
 const dist=join(dirname(fileURLToPath(import.meta.url)),'..','dist');
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());
  if(url.origin!=='https://panel.test')return route.abort();
  if(url.pathname.startsWith('/api/admin/')){
   const response=await f.request(new Request(req.url(),{method:req.method(),headers:req.headers(),body:req.postData()||undefined}));
   return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
  }
  const rel=/^\/(assets|formatos)\//.test(url.pathname)?url.pathname.slice(1):'index.html';
  return route.fulfill({path:join(dist,rel),contentType:({'.js':'application/javascript','.css':'text/css','.html':'text/html','.png':'image/png'} as Record<string,string>)[extname(rel)]});
 });
 await page.goto('/paqueteria');await expect(page.getByRole('heading',{name:'Paquetería',exact:true})).toBeVisible();
 await page.getByLabel('Mes',{exact:true}).fill('2026-03');
 await page.getByRole('button',{name:'Nueva jornada'}).click();
 const form=page.getByRole('dialog',{name:'Nueva jornada'});
 await form.getByLabel('Fecha de jornada').fill('2026-03-05');
 await form.getByLabel('Ruta / zona').fill('Ruta de prueba');
 await form.getByLabel('Tarifa base (€, sin IVA) · por jornada o paquete').fill('100');
 await form.getByLabel('Coste del conductor (€) · vacío si no sabemos').fill('40');
 await form.getByLabel('Pagado al conductor (€) · 0 si consta pendiente').fill('0');
 await expect(form.getByLabel('Cobrado imputado a base (€, sin IVA)')).toBeVisible();
 await expect(form.getByText('Introduce solo la parte de base',{exact:false})).toBeVisible();
 await form.getByLabel('Nombre empresa').fill('Cliente ficticio A');
 await form.getByLabel('Nombre conductor').fill('Repartidor de prueba');
 await form.getByLabel('Nota interna (no aparece en informe cliente)').fill('Secreto ficticio');
 await form.getByLabel('Cobrado imputado a base (€, sin IVA)').fill('121');
 await form.getByRole('button',{name:'Guardar',exact:true}).click();
 await expect(form.getByText('El cobrado supera la base del servicio.',{exact:false})).toBeVisible();
 expect(await f.DB.prepare('SELECT count(*) n FROM g_paqueteria_jornadas').first()).toEqual({n:0});
 await form.getByLabel('Cobrado imputado a base (€, sin IVA)').fill('');
 await form.getByRole('button',{name:'Guardar',exact:true}).click();
 await expect(form).toHaveCount(0);await expect(page.getByText('Ruta de prueba',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Editar',exact:true}).click();
 const edit=page.getByRole('dialog',{name:'Editar jornada'});await edit.getByLabel('Facturado base (€, sin IVA) · solo si consta factura').fill('60');await edit.getByRole('button',{name:'Guardar',exact:true}).click();await expect(edit).toHaveCount(0);
 expect((await f.DB.prepare('SELECT facturado,coste,pagado FROM g_paqueteria_jornadas').first())).toEqual({facturado:6000,coste:4000,pagado:0});
 // Segundo cliente por el mismo backend fixture, luego refrescar.
 const response=await f.request(new Request('https://panel.test/api/admin/gestion/paqueteria',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),fecha:'2026-03-06',empresa:'Cliente ficticio B',conductor:'Otro conductor QA',ruta:'Otra ruta QA',modalidad:'jornada',tarifa:12000,facturado:0,cobrado:0,coste:4000,pagado:0})}));
 expect(response.status).toBe(201);
 await page.reload();await page.getByLabel('Mes',{exact:true}).fill('2026-03');
 await page.getByLabel('Selecciona empresa').selectOption({label:'Cliente ficticio A · sin ficha'});
 await page.getByRole('button',{name:'Vista previa / PDF cliente'}).click();
 const doc=page.getByRole('article',{name:'Informe de paquetería para imprimir'});
 await expect(doc).toContainText('Cliente ficticio A');await expect(doc).toContainText('Cobrado imputado a base (sin IVA)');await expect(doc).toContainText('no el importe bruto de una transferencia');await expect(doc).not.toContainText('Cliente ficticio B');await expect(doc).not.toContainText('Repartidor de prueba');await expect(doc).not.toContainText('Secreto ficticio');await expect(doc).not.toContainText('Coste');await expect(doc).not.toContainText('Pagado');
 await page.emulateMedia({media:'print'});
 await expect(page.getByRole('heading',{name:'Paquetería',exact:true})).not.toBeVisible();
 await expect(doc).toBeVisible();
 await page.pdf({path:test.info().outputPath('cliente-sintetico.pdf'),printBackground:true,preferCSSPageSize:true});
 await page.emulateMedia({media:'screen'});
 await page.getByRole('button',{name:'Cerrar',exact:true}).click();
 await page.getByRole('button',{name:'Vista previa / PDF interno'}).click();
 await expect(doc).toContainText('Cliente ficticio B');await expect(doc).toContainText('Coste');await expect(doc).toContainText('Cobrado imputado a base (sin IVA)');
 await page.emulateMedia({media:'print'});
 await expect(page.getByRole('heading',{name:'Paquetería',exact:true})).not.toBeVisible();
 await page.pdf({path:test.info().outputPath('interno-sintetico.pdf'),printBackground:true,preferCSSPageSize:true});
 }finally{await f.close();}
});
