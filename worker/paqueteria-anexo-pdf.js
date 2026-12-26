// Deterministic separate PDF, never modifies/merges the original invoice bytes.
import { fail, moneyText } from './fiscal.js';
const hex=text=>Array.from(String(text),c=>{const n=c.charCodeAt(0);if(c==='€')return '80';if(n<32||n>255||n===127||n>=128&&n<=159)fail('pdf_texto_no_admitido',409);return n.toString(16).padStart(2,'0')}).join('');
const wrap=(text,max=80)=>{const lines=[];let rest=String(text).replace(/\s+/gu,' ').trim();while(rest.length>max){let i=rest.lastIndexOf(' ',max);if(i<1)i=max;lines.push(rest.slice(0,i));rest=rest.slice(i).trim()}if(rest)lines.push(rest);return lines;};
const money=n=>moneyText(n,'EUR').replace('.',',')+' €';
const fecha=d=>d.split('-').reverse().join('/');
export function routeAnnexPdf(snapshot,sha){
 const header=['VELAI · ANEXO DE RUTAS','Detalle de servicios de reparto · no es una factura',...wrap(snapshot.cliente.nombre,75),`${fecha(snapshot.desde)} a ${fecha(snapshot.hasta)} · EUR`, 'Referencia de detalle: '+sha];let rows=[];
 for(const r of snapshot.fuentes){rows.push(`${fecha(r.fecha)} · ${r.modalidad==='jornada'?'Por jornada':'Por paquete entregado'} · ${r.cantidad} × ${money(r.tarifa)} = ${money(r.subtotal)}`,...wrap('Ruta: '+(r.ruta||'Sin zona')+' · Paquetes: '+(r.paquetes??'No consta')), '');}
 rows.push('TOTAL BASE DE SERVICIOS: '+money(snapshot.base_provisional),'Anexo separado del original fiscal. No solicita pago.');
 const pages=[];while(rows.length){pages.push(rows.splice(0,39));}
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];const kids=[];
 for(const [index,content] of pages.entries()){
  const page=objects.length+1,stream=page+1;kids.push(page+' 0 R');const cmds=['1 .42 .10 rg 38 808 519 4 re f'];let y=783;
  for(const [i,text] of [...header,'',...content,'',`Página ${index+1} de ${pages.length}`].entries()){if(y<35)fail('pdf_demasiado_extenso',409);const size=i===0?16:10;cmds.push(`.16 .12 .10 rg BT /F1 ${size} Tf 40 ${y} Td <${hex(text)}> Tj ET`);y-=i===0?26:15;}
  const bytes=cmds.join('\n')+'\n';objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${stream} 0 R >>`,`<< /Length ${bytes.length} >>\nstream\n${bytes}endstream`);
 }
 objects[1]=`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;let pdf='%PDF-1.4\n';const offsets=[0];objects.forEach((s,i)=>{offsets.push(pdf.length);pdf+=`${i+1} 0 obj\n${s}\nendobj\n`;});const start=pdf.length;pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
 if(pdf.length>128*1024)fail('pdf_demasiado_extenso',409);return pdf;
}
