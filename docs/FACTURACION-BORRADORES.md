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

## Clientes y proveedores

La migración 0074 completa el catálogo externo compartido con Compras. Aplicar
después de 0073 y antes del Worker y panel nuevos. Las fichas anteriores quedan
«Sin clasificar» y se pueden reutilizar o clasificar explícitamente. Compras y
las facturas recibidas ofrecen proveedores; las emitidas ofrecen clientes.
Una ficha marcada «Ambos» está disponible en las dos listas.

Al elegir otra ficha se copian razón social, NIF y domicilio fiscal a esa factura.
No se cambian automáticamente los datos guardados al editar/reabrir una factura.
Las fichas permiten persona y teléfono de contacto opcionales, que no se copian
ni muestran en las facturas. Para no romper los nombres históricos, la edición
de ficha conserva su razón social; permite corregir rol, NIF, domicilio y contacto.

## Cuentas de cobro (sólo borrador de venta EUR)

En Facturación → Cuentas de cobro se vinculan dos opciones a cuentas EUR
existentes del emisor: **Cuenta VELAI** (principal) y **Cuenta del préstamo**
(alternativa manual autorizada). Aplicar 0075 después de 0074 antes de publicar;
la migración no vincula ni activa ninguna cuenta. Solo admite IBAN español
válido en este flujo. Comprobar la titularidad y autorización antes de introducirlo
(el dígito de control no prueba el titular). El catálogo muestra sólo cuatro
dígitos. En un borrador, marcar “Pago por transferencia” no asigna una cuenta
por defecto: sin elegir una, la vista no muestra IBAN. Al guardar se conserva
la copia de la cuenta seleccionada; cambiar la configuración no modifica
los borradores existentes, y desmarcar y guardar retira sus datos del borrador.
El PDF de revisión no solicita pagos. Los originales y las muestras PR no se
modifican ni incluyen los datos del nuevo selector.

La alternativa manual del préstamo puede referenciar la cuenta EUR común de
los promotores si ya figura como destino de un préstamo desembolsado y el
emisor es una sociedad. La cuenta principal sólo admite cuentas del emisor.
No se cambia la titularidad, no se duplica la cuenta y no se modifica caja.
La elegibilidad se comprueba al configurar y al elegir un nuevo borrador.
