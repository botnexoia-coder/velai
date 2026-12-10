-- Aceptación versionada de las condiciones de uso del panel administrativo.
-- La identidad ya está verificada por Cloudflare Access; aquí se conserva la
-- evidencia mínima necesaria, sin IP ni otros datos técnicos adicionales.
CREATE TABLE panel_terms_acceptances (
  email TEXT NOT NULL COLLATE NOCASE,
  version TEXT NOT NULL,
  document_sha256 TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  role_at_acceptance TEXT NOT NULL CHECK (role_at_acceptance IN ('velai', 'cliente')),
  tenant_id_at_acceptance TEXT,
  PRIMARY KEY (email, version)
);

CREATE INDEX idx_panel_terms_acceptances_date
  ON panel_terms_acceptances(accepted_at);
