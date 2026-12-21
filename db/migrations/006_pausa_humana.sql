-- Pausa del agente cuando una persona del equipo responde desde el celular
-- (coexistencia). Hasta esta hora el agente no contesta en esa conversación.
ALTER TABLE leads ADD COLUMN paused_until TEXT;
