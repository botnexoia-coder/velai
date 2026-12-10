import { useEffect, useRef, useState } from 'react';
import { traducir } from '../api/errors';
import { useAcceptPanelTerms, usePanelTerms } from '../hooks/queries';

export function PanelTerms({ required = false }: { required?: boolean }) {
  const { data, error, isPending, refetch } = usePanelTerms();
  const accept = useAcceptPanelTerms();
  const [checked, setChecked] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => { heading.current?.focus(); }, [data?.document.version]);

  if (isPending) return required ? <main className="terms-gate"><p role="status">Cargando las condiciones…</p></main> : <div className="terms-page"><p role="status">Cargando las condiciones…</p></div>;
  if (error || !data) return required ? <main className="terms-gate"><div className="terms-error" role="alert"><strong>No pudimos cargar las condiciones.</strong><button className="btn" type="button" onClick={() => void refetch()}>Reintentar</button></div></main> : <div className="terms-page"><div className="terms-error" role="alert"><strong>No pudimos cargar las condiciones.</strong><button className="btn" type="button" onClick={() => void refetch()}>Reintentar</button></div></div>;

  const { document, acceptance } = data;
  const acceptedDate = acceptance.acceptedAt
    ? new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(acceptance.acceptedAt))
    : null;

  const content = (
      <article className="terms-sheet" aria-labelledby="terms-title">
        <header className="terms-head">
          <div>
            <span className="terms-brand">VELAI · PANEL ADMINISTRATIVO</span>
            <h1 id="terms-title" ref={heading} tabIndex={-1}>{document.title}</h1>
            <p>Versión {document.version} · actualizada el {document.updatedAt}</p>
          </div>
          <button className="btn alt terms-print" type="button" onClick={() => window.print()}>Imprimir o guardar</button>
        </header>

        {required ? <div className="terms-required">
          <strong>{acceptance.previouslyAcceptedVersion ? 'Hemos actualizado nuestras condiciones.' : 'Necesitamos tu aceptación para continuar.'}</strong>
          <span>{acceptance.previouslyAcceptedVersion
            ? 'Como hacemos cambios para mejorar y proteger el servicio, revisa la nueva versión y acéptala para continuar.'
            : 'Lee este documento. El panel permanecerá bloqueado hasta que aceptes la versión vigente.'}</span>
        </div> : null}
        {acceptedDate ? <p className="terms-accepted" role="status">Aceptada el {acceptedDate}</p> : null}

        <div className="terms-copy">
          <p className="terms-intro">{document.introduction}</p>
          {document.sections.map(section => <section key={section.title}>
            <h2>{section.title}</h2>
            {section.paragraphs.map(paragraph => <p key={paragraph}>{paragraph}</p>)}
          </section>)}
          <section>
            <h2>Documentos relacionados y contacto</h2>
            <p>
              Consulta las <a href={document.links.serviceTerms} target="_blank" rel="noreferrer">Condiciones generales del servicio</a>
              {' '}y la <a href={document.links.privacy} target="_blank" rel="noreferrer">Política de privacidad</a>.
              Para consultas, escribe a <a href={document.links.contact}>privacidad@hirevai.com</a>.
            </p>
          </section>
        </div>

        {required ? <footer className="terms-actions">
          {!acceptance.storageAvailable ? <p role="alert">No se puede comprobar ni registrar la aceptación ahora mismo. Reintenta en unos minutos.</p> : null}
          <label className="terms-check">
            <input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
            <span>He leído y acepto las Condiciones de uso del Panel Administrativo de Velai, versión {document.version}.</span>
          </label>
          {accept.error ? <p role="alert">{traducir(accept.error)}</p> : null}
          <button
            className="btn"
            type="button"
            disabled={!checked || !acceptance.storageAvailable || accept.isPending}
            onClick={() => accept.mutate({ version: document.version, documentSha256: document.documentSha256 })}
          >
            {accept.isPending ? 'Registrando…' : 'Aceptar y entrar al panel'}
          </button>
          <small>Guardaremos la cuenta, la versión y la fecha de aceptación como comprobante. No guardamos tu IP ni datos del navegador para este registro.</small>
        </footer> : null}
      </article>
  );
  return required ? <main className="terms-gate">{content}</main> : <div className="terms-page">{content}</div>;
}
