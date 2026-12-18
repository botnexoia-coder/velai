# Series orientativas y borradores de facturación

El panel no emite facturas fiscales. La ruta de emisión conserva el bloqueo de la
versión anterior; una factura emitida por otro programa se registra conservando
su fecha, número y PDF original.

- En Facturación se puede consultar el catálogo por emisor y ejercicio. F y R
  son las familias previstas. ALQ y VEH se muestran como **propuestas para
  asesoría**, no como series fiscales habilitadas. PR sigue siendo una familia
  separada de pruebas históricas. Añadir un prefijo con nombre sólo lo pone a
  disposición de los borradores del emisor seleccionado.
- El próximo consecutivo es **orientativo**: para el mismo emisor/ejercicio,
  refleja el contador conocido y, para facturas ordinarias o rectificativas, los
  originales externos registrados que coinciden con el formato
  `PREFIJO-AAAA-NNN`. No deben rellenarse huecos históricos. Los originales que
  falten del panel o usen otro formato deben comprobarse en el programa emisor.
- «Vista previa sin guardar» recalcula en el servidor sin escribir. «Guardar
  borrador» conserva el borrador y, cuando se selecciona, únicamente el prefijo.
  Desde el detalle se puede reabrir, editar y usar «Ver / imprimir borrador».
  La hoja muestra **BORRADOR / SIN VALIDEZ FISCAL** y el número rojo es sólo una
  muestra. No suple NIF/domicilio faltantes con datos ficticios, no muestra
  notas internas ni consume un consecutivo fiscal o de PR.
- Las copias PR siguen generándose y reimprimiéndose en su flujo anterior.
  Nunca se convierten en facturas reales.

La migración 0073 es aditiva. Aplicarla después de 0072 y antes de publicar
el Worker y el panel que la consultan, primero en un entorno de validación.
No cambia registros previos, ni contadores, ni movimientos, ni despliega emisión. Probar en SQLite local con
`node --test test/facturas-numeracion.test.js test/fiscal.test.js`. Para
ver el flujo completo sin cuentas reales, usar `scripts/preview-gestion.mjs`
con el panel construido.
