// Documento versionado que se presenta a toda cuenta antes de usar el panel.
// Cambiar el contenido exige nueva versión y nuevo SHA-256: las aceptaciones
// anteriores no se reinterpretan como consentimiento de un texto posterior.
export const PANEL_TERMS_VERSION = '2026-12-10-v1';
export const PANEL_TERMS_SHA256 = 'db68a54c1fb6cde48e5f0a2dab32428f980874895db9c3cca77c35c747f0107c';

export const PANEL_TERMS = Object.freeze({
  version: PANEL_TERMS_VERSION,
  documentSha256: PANEL_TERMS_SHA256,
  updatedAt: '2026-12-10',
  title: 'Condiciones de uso del Panel Administrativo de Velai',
  introduction: 'Estas condiciones regulan el acceso y uso del panel administrativo de Velai. Complementan la propuesta comercial o contrato aplicable, las Condiciones del Servicio y la Política de Privacidad. Puedes imprimir o guardar esta versión antes de aceptarla.',
  sections: [
    {
      title: '1. Cuenta, autorización y seguridad',
      paragraphs: [
        'El acceso es personal y está limitado a las personas autorizadas por Velai o por el negocio cliente. No compartas la cuenta ni permitas que otra persona utilice tu sesión.',
        'Debes proteger los dispositivos y cuentas vinculadas, cerrar la sesión en equipos compartidos y comunicar sin demora cualquier acceso no autorizado o pérdida de control de la cuenta.'
      ]
    },
    {
      title: '2. Uso permitido del panel',
      paragraphs: [
        'El panel se utilizará únicamente para gestionar la operación legítima del negocio: conversaciones, clientes, solicitudes, citas, contenidos, integraciones y demás funciones contratadas.',
        'No está permitido acceder a datos ajenos, eludir controles de seguridad, extraer información de forma masiva, introducir código malicioso, interferir con el servicio ni utilizarlo para actividades ilegales, engañosas o que vulneren derechos de terceros.'
      ]
    },
    {
      title: '3. Datos y contenidos del negocio',
      paragraphs: [
        'El negocio es responsable de que la información que incorpora al panel sea correcta, esté actualizada y pueda utilizarse legítimamente. Esto incluye precios, horarios, servicios, mensajes, archivos, datos de clientes y reglas de atención.',
        'No deben introducirse datos personales o confidenciales que no sean necesarios. Cada organización debe informar a sus clientes y contar con la base jurídica que corresponda para el tratamiento de sus datos.'
      ]
    },
    {
      title: '4. Inteligencia artificial y revisión humana',
      paragraphs: [
        'Las respuestas y propuestas generadas mediante inteligencia artificial pueden contener errores u omisiones. El usuario debe revisar la información relevante y mantener supervisión humana, especialmente antes de confirmar precios, compromisos, decisiones o comunicaciones sensibles.',
        'El servicio no sustituye asesoramiento médico, jurídico, financiero ni profesional cualificado, ni debe utilizarse para adoptar decisiones automatizadas con efectos jurídicos sobre una persona.'
      ]
    },
    {
      title: '5. Conversaciones, clientes y confidencialidad',
      paragraphs: [
        'La información visible en el panel puede ser confidencial. Solo debe consultarse y compartirse con personas que necesiten conocerla para prestar el servicio o atender al cliente.',
        'Queda prohibido copiar, publicar o reutilizar conversaciones, archivos o datos personales para fines distintos de los autorizados por el negocio, el contrato y la normativa aplicable.'
      ]
    },
    {
      title: '6. Integraciones y servicios de terceros',
      paragraphs: [
        'Algunas funciones dependen de proveedores de mensajería, calendario, infraestructura, inteligencia artificial u otros servicios externos. Su disponibilidad y uso también están sujetos a las condiciones y políticas de esos proveedores.',
        'El usuario solo debe conectar cuentas y canales que esté autorizado a administrar. La retirada de permisos o los cambios realizados por un proveedor pueden limitar temporalmente determinadas funciones.'
      ]
    },
    {
      title: '7. Disponibilidad, mantenimiento y cambios',
      paragraphs: [
        'Velai procura mantener el servicio disponible y protegido, pero pueden producirse interrupciones por mantenimiento, incidencias técnicas, proveedores externos o causas fuera de su control.',
        'Las funciones pueden evolucionar para mejorar la seguridad, cumplir obligaciones legales o adaptar el servicio. Los cambios sustanciales de estas condiciones se identificarán mediante una nueva versión y requerirán una nueva aceptación.'
      ]
    },
    {
      title: '8. Plan contratado, pagos y suspensión',
      paragraphs: [
        'El alcance, precio, límites y duración del servicio son los acordados en la propuesta comercial o contrato aplicable. La aceptación de estas condiciones no modifica por sí sola esas condiciones económicas.',
        'Velai podrá limitar o suspender el acceso ante impago, uso abusivo, riesgo de seguridad o incumplimiento grave, sin perjuicio de las obligaciones de conservación, devolución o supresión de datos que resulten aplicables.'
      ]
    },
    {
      title: '9. Propiedad intelectual',
      paragraphs: [
        'El software, diseño, marcas y elementos propios del panel pertenecen a Velai o a sus licenciantes. La cuenta recibe únicamente un derecho limitado de uso durante la vigencia del servicio.',
        'Los contenidos aportados por el negocio siguen perteneciendo a su titular. Su incorporación al panel autoriza a Velai a tratarlos solo en la medida necesaria para prestar, proteger y mantener el servicio.'
      ]
    },
    {
      title: '10. Protección de datos, responsabilidad y ley aplicable',
      paragraphs: [
        'El tratamiento de datos se rige por la Política de Privacidad, el acuerdo o encargo aplicable y la normativa vigente. Las funciones del negocio y de Velai respecto de cada tratamiento se determinarán según el servicio contratado y el uso real de los datos.',
        'En la medida permitida por la ley, cada parte responde de sus propios actos, configuraciones y obligaciones. Estas condiciones se rigen por la legislación española, sin limitar derechos imperativos que resulten aplicables.'
      ]
    }
  ],
  links: {
    serviceTerms: 'https://hirevai.com/condiciones/',
    privacy: 'https://hirevai.com/privacidad/',
    contact: 'mailto:privacidad@hirevai.com'
  }
});

export function panelTermsCanonical() {
  const { documentSha256: _ignored, ...document } = PANEL_TERMS;
  return JSON.stringify(document);
}

export async function panelTermsAcceptance(env, email) {
  const row = await env.DB.prepare(`SELECT version, document_sha256, accepted_at
    FROM panel_terms_acceptances WHERE lower(email)=?
    ORDER BY accepted_at DESC LIMIT 1`)
    .bind(String(email || '').toLowerCase()).first();
  const accepted = row?.version === PANEL_TERMS_VERSION && row?.document_sha256 === PANEL_TERMS_SHA256;
  return {
    accepted,
    acceptedAt: accepted ? row.accepted_at : null,
    previouslyAcceptedVersion: !accepted && row?.version ? row.version : null,
  };
}
