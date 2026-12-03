-- Aviso excepcional para una cuota ya vencida; no modifica su vencimiento.
-- Sin avisos ni aplazamientos iniciales. La siguiente cuota no hereda el plazo.
ALTER TABLE cobros_ciclos ADD COLUMN corte_diferido TEXT;
ALTER TABLE cobros_ciclos ADD COLUMN aviso_web_id TEXT;
ALTER TABLE cobros_ciclos ADD COLUMN aviso_web_texto TEXT;
ALTER TABLE cobros_ciclos ADD COLUMN aviso_web_publicado_en TEXT;
-- El corte manual también se comprueba dentro de la transacción, aunque entre
-- después de la lectura preliminar del formulario.
CREATE TRIGGER cobros_aviso_sin_manual BEFORE UPDATE OF aviso_web_id ON cobros_ciclos
WHEN NEW.aviso_web_id IS NOT NULL AND NEW.aviso_web_id IS NOT OLD.aviso_web_id
  AND EXISTS(SELECT 1 FROM cobros_servicio s WHERE s.tenant_id=NEW.tenant_id AND s.suspendido=1)
BEGIN SELECT RAISE(ABORT,'cobros_manual_conflict'); END;
