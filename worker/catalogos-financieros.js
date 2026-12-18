import { HttpError } from './app.js';
// Se conservan las identidades fiscales históricas; las nuevas referencias deben
// salir del catálogo. No se confunden proveedores con entidades emisoras propias.
export async function empresaDeCatalogo(db, nombre, rol = null) {
 if (!nombre) return null;
 const row = await db.prepare(rol?'SELECT nombre,rol FROM g_terceros WHERE nombre=? COLLATE NOCASE':'SELECT nombre FROM g_terceros WHERE nombre=? COLLATE NOCASE').bind(nombre.trim()).first();
 if (!row) throw new HttpError(400,'empresa_desconocida');
 if (rol && ![rol,'ambos','sin_clasificar'].includes(row.rol)) throw new HttpError(400,'empresa_rol_incompatible');
 return row.nombre;
}
