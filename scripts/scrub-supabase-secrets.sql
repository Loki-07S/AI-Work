-- AIWork: Scrub existing secret patterns from Supabase PostgreSQL tables.
-- DO NOT RUN AUTOMATICALLY — review first, then run in Supabase SQL Editor.
-- Covers: Anthropic, OpenAI, GitHub, AWS, Stripe, Slack, Google API keys,
-- JWTs, PEM private keys, Authorization: Bearer, credentialed DB URIs,
-- and generic key/secret/token/password assignments.

BEGIN;

-- 1. Add redaction columns if missing
ALTER TABLE events ADD COLUMN IF NOT EXISTS redactions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN IF NOT EXISTS redaction_version INTEGER NOT NULL DEFAULT 1;

-- 2. Helper function (PostgreSQL) to redact all secret patterns in a text value
CREATE OR REPLACE FUNCTION aiwork_redact_text(input_text TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  out_text TEXT := input_text;
BEGIN
  IF out_text IS NULL OR out_text = '' THEN
    RETURN out_text;
  END IF;

  -- Credentialed connection strings
  out_text := regexp_replace(
    out_text,
    '\m(?:postgres(?:ql)?|mongodb(?:\+srv)?|redis|mysql)://[^\s"''`<>@:]+:[^\s"''`<>@]+@[^\s"''`<>]+',
    '[REDACTED:connection_string]',
    'gi'
  );

  -- Authorization: Bearer <token>
  out_text := regexp_replace(
    out_text,
    '(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}',
    '\1[REDACTED:bearer]',
    'gi'
  );

  -- PEM private key blocks
  out_text := regexp_replace(
    out_text,
    '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----',
    '[REDACTED:pem]',
    'g'
  );

  -- Anthropic keys
  out_text := regexp_replace(out_text, '\msk-ant-[A-Za-z0-9_-]{16,}\M', '[REDACTED:anthropic_key]', 'g');

  -- Stripe keys
  out_text := regexp_replace(out_text, '\m(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\M', '[REDACTED:stripe_key]', 'g');
  out_text := regexp_replace(out_text, '\mwhsec_[A-Za-z0-9]{16,}\M', '[REDACTED:stripe_key]', 'g');

  -- OpenAI-style keys
  out_text := regexp_replace(out_text, '\msk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\M', '[REDACTED:openai_key]', 'g');

  -- GitHub tokens
  out_text := regexp_replace(out_text, '\m(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\M', '[REDACTED:github_token]', 'g');
  out_text := regexp_replace(out_text, '\mgithub_pat_[A-Za-z0-9_]{20,}\M', '[REDACTED:github_token]', 'g');

  -- AWS Access Key IDs & Secret Access Keys
  out_text := regexp_replace(out_text, '\m(?:AKIA|ASIA)[0-9A-Z]{16}\M', '[REDACTED:aws_access_key]', 'g');
  out_text := regexp_replace(
    out_text,
    '(\maws_secret_access_key\s*[:=]\s*["'']?)[A-Za-z0-9/+=]{30,45}(["'']?)',
    '\1[REDACTED:aws_secret_key]\2',
    'gi'
  );

  -- Slack tokens
  out_text := regexp_replace(out_text, '\mxox[baprs]-[A-Za-z0-9-]{10,}\M', '[REDACTED:slack_token]', 'g');

  -- Google API keys
  out_text := regexp_replace(out_text, '\mAIza[0-9A-Za-z_-]{30,}\M', '[REDACTED:google_api_key]', 'g');

  -- JWTs
  out_text := regexp_replace(
    out_text,
    '\meyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\M',
    '[REDACTED:jwt]',
    'g'
  );

  -- Generic key/secret/token/password assignments
  out_text := regexp_replace(
    out_text,
    '("?[A-Za-z0-9_.-]*(?:key|secret|token|password|passwd|pwd|credential)[A-Za-z0-9_.-]*"?\s*:\s*["''])(?!\[REDACTED:)([^"''\r\n]{4,})(["''])',
    '\1[REDACTED:secret]\3',
    'gi'
  );
  out_text := regexp_replace(
    out_text,
    '(\m[A-Za-z0-9_.-]*(?:key|secret|token|password|passwd|pwd|credential)[A-Za-z0-9_.-]*\s*=\s*["'']?)(?!\[REDACTED:)([^\s"''\r\n()]{4,})(["'']?)',
    '\1[REDACTED:secret]\3',
    'gi'
  );

  RETURN out_text;
END;
$$;

-- 3. Scrub tasks.title
UPDATE tasks
SET title = aiwork_redact_text(title),
    updated_at = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
WHERE title IS DISTINCT FROM aiwork_redact_text(title);

-- 4. Scrub events (summary, payload_json, raw_payload)
UPDATE events
SET summary = aiwork_redact_text(summary),
    payload_json = aiwork_redact_text(payload_json),
    raw_payload = aiwork_redact_text(raw_payload),
    redactions = GREATEST(redactions, 1),
    redaction_version = 1,
    updated_at = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
WHERE summary IS DISTINCT FROM aiwork_redact_text(summary)
   OR payload_json IS DISTINCT FROM aiwork_redact_text(payload_json)
   OR raw_payload IS DISTINCT FROM aiwork_redact_text(raw_payload);

-- 5. Scrub checkpoints.label
UPDATE checkpoints
SET label = aiwork_redact_text(label),
    updated_at = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
WHERE label IS NOT NULL
  AND label IS DISTINCT FROM aiwork_redact_text(label);

-- 6. Clean up helper function
DROP FUNCTION IF EXISTS aiwork_redact_text(TEXT);

COMMIT;
