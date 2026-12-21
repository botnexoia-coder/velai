// PDF 1.4 autocontenido, A4, Helvetica WinAnsi; solo el formato de
// factura ordinaria general de una página. No se pierde texto al desbordar:
// en ese caso se rechaza ANTES de asignar el número. Nada de red o HTML.
import { fail, moneyText } from './fiscal.js';
const hex = text => Array.from(text,c=>{
 const n=c.charCodeAt(0);
 if(c==='€')return '80';
 if(n<32||n>255||n===127||n>=128&&n<=159)fail('pdf_texto_no_admitido',409);
 return n.toString(16).padStart(2,'0');
}).join('');
const wrap = (text,n) => {
 const words=String(text).replace(/\s+/g,' ').trim().split(' '), lines=[];
 let line='';
 for(let word of words){
  if(line&&line.length+word.length+1>n){lines.push(line);line='';}
  while(word.length>n){lines.push(word.slice(0,n));word=word.slice(n);}
  line+=(line?' ':'')+word;
 }
 if(line)lines.push(line);
 return lines;
};
export function originalPdf({emisor,factura,numero,fecha_emision,fecha_operacion,iban}) {
 let y=788;const cmds=['0.98 0.39 0.12 rg 46 814 503 4 re f','0.12 0.12 0.13 rg'];
 function line(text,{size=11,bold=false,max=52,gap=15}={}){
  for(const p of wrap(text,max)){
   if(y<55) fail('pdf_demasiado_extenso',409);
   cmds.push(`BT /${bold?'F2':'F1'} ${size} Tf 46 ${y} Td <${hex(p)}> Tj ET`);
   y-=gap;
  }
 }
 const amount=n=>moneyText(n,'EUR')+' EUR';
 line('VELAI',{size:20,bold:true,gap:26,max:42});
 line('FACTURA '+numero,{size:17,bold:true,gap:23,max:48});
 line('Fecha de expedición: '+fecha_emision);
 line('Fecha de operación: '+fecha_operacion);
 y-=10;line('EMISOR',{bold:true});
 line(emisor.nombre);line('NIF: '+emisor.nif);line(emisor.direccion);
 y-=10;line('CLIENTE',{bold:true});
 line(factura.contraparte_nombre);line('NIF: '+factura.contraparte_nif);line(factura.contraparte_direccion);
 y-=13;line('CONCEPTO',{bold:true});
 for(const l of factura.lineas){
  line(l.descripcion,{bold:true});
  line(`Cantidad: ${l.cantidad} · Precio unitario: ${amount(l.precio_unitario)}`);
  if(l.descuento)line('Descuento: '+amount(l.descuento));
  line(`Base: ${amount(l.base)} · IVA ${l.iva_bp/100}%: ${amount(l.iva)}`);
  line('Subtotal: '+amount(l.total));
  y-=8;
 }
 if(factura.nota_fiscal)line(factura.nota_fiscal);
 y-=7;line('BASE IMPONIBLE: '+amount(factura.base),{bold:true});
 const iva=new Map();for(const l of factura.lineas){const old=iva.get(l.iva_bp)||[0,0];iva.set(l.iva_bp,[old[0]+l.base,old[1]+l.iva]);}
 for(const [bp,[base,cuota]] of iva)line(`IVA ${bp/100}% sobre ${amount(base)}: ${amount(cuota)}`);
 line('TOTAL: '+amount(factura.total),{size:16,bold:true,gap:23,max:50});
 if(iban){y-=10;line('Pago por transferencia',{bold:true});line('IBAN: '+iban.match(/.{1,4}/g).join(' '));}
 const stream=cmds.join('\n')+'\n';
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',`<< /Length ${stream.length} >>\nstream\n${stream}endstream`];
 let pdf='%PDF-1.4\n';const offsets=[0];
 objects.forEach((s,i)=>{offsets.push(pdf.length);pdf+=`${i+1} 0 obj\n${s}\nendobj\n`;});
 const start=pdf.length;
 pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
 return pdf;
}
