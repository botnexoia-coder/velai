// PDF A4 autocontenido. Se rechazan textos o líneas que no quepan antes de
// reservar número; el original se guarda exactamente como estos bytes ASCII.
import { fail, moneyText } from './fiscal.js';
import { logo } from './factura-logo.js';
const hex=text=>Array.from(text,c=>{
 const n=c.charCodeAt(0);
 if(c==='€')return '80';
 if(n<32||n>255||n===127||n>=128&&n<=159)fail('pdf_texto_no_admitido',409);
 return n.toString(16).padStart(2,'0');
}).join('');
// Anchuras aproximadas conservadoras en Helvetica: reserva espacio extra para
// negritas y acentos. No trunca caracteres; las palabras largas se dividen.
const charWidth=c=>{
 if(' ilI.,:;!|\'\x60'.includes(c))return .30;
 if('mwMW@%&'.includes(c))return .90;
 if(/[A-ZÁÉÍÓÚÑÜ]/.test(c))return .75;
 if(/[0-9]/.test(c))return .58;
 return .60;
};
const width=(text,size,bold=false)=>[...text].reduce((n,c)=>n+charWidth(c),0)*size*(bold?1.06:1);
function wrap(text,limit,size,bold=false){
 const words=String(text).replace(/\s+/g,' ').trim().split(' '),lines=[];
 let line='';
 for(let word of words){
  if(line&&width(line+' '+word,size,bold)>limit){lines.push(line);line='';}
  while(width(word,size,bold)>limit){
   let n=1;while(n<word.length&&width(word.slice(0,n+1),size,bold)<=limit)n++;
   lines.push(word.slice(0,n));word=word.slice(n);
  }
  line+=(line?' ':'')+word;
 }
 if(line)lines.push(line);return lines;
}
const rgb={ink:'0.16 0.12 0.10',orange:'1 .42 .10',muted:'.47 .42 .38',paper:'.97 .95 .94',line:'.90 .86 .83',white:'1 1 1'};
const formatDate=d=>d.split('-').reverse().join('/');
const amount=n=>moneyText(n,'EUR').replace('.',',')+' €';
export function originalPdf({emisor,factura,numero,fecha_emision,fecha_operacion,iban}) {
 const cmds=[];
 const rect=(x,y,w,h,color)=>cmds.push(`${rgb[color]} rg ${x} ${y} ${w} ${h} re f`);
 const write=(text,x,y,{size=11,bold=false,color='ink',right=false}={})=>{
  if(y<45||x<35)fail('pdf_demasiado_extenso',409);
  const a=right?x-width(text,size,bold):x;
  if(a<35||a+width(text,size,bold)>560)fail('pdf_demasiado_extenso',409);
  cmds.push(`${rgb[color]} rg BT /${bold?'F2':'F1'} ${size} Tf ${a.toFixed(2)} ${y.toFixed(2)} Td <${hex(text)}> Tj ET`);
 };
 const block=(text,x,y,w,opt={})=>{
  const size=opt.size??11, gap=opt.gap??15;
  for(const l of wrap(text,w,size,opt.bold)){write(l,x,y,opt);y-=gap;}
  return y;
 };
 rect(36,813,523,5,'orange');
 // JPEG pequeño con filtro ASCIIHex para preservar identidad de bytes.
 const lw=128,lh=lw*logo.height/logo.width;
 cmds.push(`q ${lw} 0 0 ${lh.toFixed(2)} 36 ${(784-lh).toFixed(2)} cm /Im1 Do Q`);
 write('FACTURA',559,755,{size:25,bold:true,color:'orange',right:true});
 rect(36,681,523,54,'paper');
 write('NÚMERO DE FACTURA',49,716,{size:9,bold:true,color:'muted'});
 write(numero,49,692,{size:17,bold:true});
 write('FECHA DE EXPEDICIÓN',313,716,{size:9,bold:true,color:'muted'});
 write(formatDate(fecha_emision),313,692,{size:15,bold:true});
 const party=(title,nombre,nif,direccion,x)=>{
  write(title,x,651,{size:10,bold:true,color:'orange'});
  let y=628;y=block(nombre,x,y,244,{size:11,bold:true,gap:15});
  y=block('NIF: '+nif,x,y-2,244,{size:11,gap:15});return block(direccion,x,y-2,244,{size:10,gap:14});
 };
 let y=Math.min(party('EMISOR',emisor.nombre,emisor.nif,emisor.direccion,42),party('CLIENTE',factura.contraparte_nombre,factura.contraparte_nif,factura.contraparte_direccion,310))-13;
 write('Fecha de operación: '+formatDate(fecha_operacion),42,y,{size:10,color:'muted'});y-=28;
 rect(36,y-20,523,24,'paper');
 write('CONCEPTO',42,y-12,{size:9,bold:true,color:'muted'});
 write('UD.',317,y-12,{size:9,bold:true,color:'muted',right:true});
 write('PRECIO SIN IVA',424,y-12,{size:9,bold:true,color:'muted',right:true});
 write('IMPORTE',553,y-12,{size:9,bold:true,color:'muted',right:true});y-=40;
 for(const l of factura.lineas){
  const first=y;
  const lowest=block(l.descripcion,42,y,220,{size:11,gap:15});
  write(String(l.cantidad),317,first,{size:10,right:true});
  write(amount(l.precio_unitario),424,first,{size:10,right:true});
  write(amount(l.base),553,first,{size:10,right:true,bold:true});
  y=lowest;
  if(l.descuento)y=block('Descuento: '+amount(l.descuento),42,y,220,{size:10,color:'muted'});
  y-=8;rect(36,y,523,0.6,'line');y-=19;
 }
 if(factura.nota_fiscal)y=block(factura.nota_fiscal,42,y,510,{size:10,color:'muted'})-7;
 write('Base imponible',405,y,{bold:true,right:true});write(amount(factura.base),553,y,{bold:true,right:true});y-=20;
 const iva=new Map();for(const l of factura.lineas){const old=iva.get(l.iva_bp)||[0,0];iva.set(l.iva_bp,[old[0]+l.base,old[1]+l.iva]);}
 for(const [bp,[base,cuota]] of iva){
  write('IVA ('+bp/100+' %) sobre '+amount(base),427,y,{size:10,right:true});write(amount(cuota),553,y,{size:11,bold:true,right:true});y-=20;
 }
 if(y<100)fail('pdf_demasiado_extenso',409);
 rect(305,y-27,254,37,'orange');
 write('TOTAL',318,y-12,{size:12,bold:true,color:'white'});write(amount(factura.total),550,y-13,{size:19,bold:true,color:'white',right:true});y-=69;
 if(iban){write('Pago por transferencia',42,y,{bold:true});y-=18;write('IBAN: '+iban.match(/.{1,4}/g).join(' '),42,y);}
 const stream=cmds.join('\n')+'\n', imageStream=logo.hex+'>\n';
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> /XObject << /Im1 7 0 R >> >> /Contents 6 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',`<< /Length ${stream.length} >>\nstream\n${stream}endstream`,`<< /Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length ${imageStream.length} >>\nstream\n${imageStream}endstream`];
 let pdf='%PDF-1.4\n';const offsets=[0];
 objects.forEach((s,i)=>{offsets.push(pdf.length);pdf+=`${i+1} 0 obj\n${s}\nendobj\n`;});
 const start=pdf.length;
 pdf+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
 return pdf;
}
