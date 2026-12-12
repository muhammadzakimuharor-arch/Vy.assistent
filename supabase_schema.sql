-- Supabase PostgreSQL schema for WhatsApp Bot Assistant (Render 24/7 + Multi-User RBAC)

-- 1. Baileys WhatsApp session storage
CREATE TABLE IF NOT EXISTS public.wa_sessions (
  session_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, key_id)
);

-- 2. Layer 1 Memory: Daily chat messages isolated per phone_number (WIB YYYY-MM-DD)
CREATE TABLE IF NOT EXISTS public.chat_messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone_number TEXT NOT NULL,
  date_str TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'model')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_user_date_created
  ON public.chat_messages (phone_number, date_str, created_at DESC, id DESC);

-- 3. Layer 2 Memory: Hierarchical summaries (daily -> weekly -> monthly) per phone_number
CREATE TABLE IF NOT EXISTS public.memory_summaries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone_number TEXT NOT NULL,
  period_type TEXT NOT NULL CHECK (period_type IN ('daily', 'weekly', 'monthly')),
  period_key TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (phone_number, period_type, period_key)
);

CREATE INDEX IF NOT EXISTS idx_memory_summaries_user_type_key
  ON public.memory_summaries (phone_number, period_type, period_key DESC);

-- 4. Layer 3 Memory: Permanent core facts per phone_number
CREATE TABLE IF NOT EXISTS public.user_facts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone_number TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  fact_value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (phone_number, fact_key)
);

CREATE INDEX IF NOT EXISTS idx_user_facts_user_updated
  ON public.user_facts (phone_number, updated_at DESC);

-- 5. Dynamic Multi-User RBAC access control
CREATE TABLE IF NOT EXISTS public.bot_users (
  phone_number TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'member')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  allowed_drive_folder_id TEXT,
  allowed_drive_folder_name TEXT,
  can_view BOOLEAN NOT NULL DEFAULT true,
  can_upload BOOLEAN NOT NULL DEFAULT true,
  can_edit BOOLEAN NOT NULL DEFAULT false,
  can_delete BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bot_users_role_active
  ON public.bot_users (role, is_active);

-- 6. Audit logs for guest/member & admin activities
CREATE TABLE IF NOT EXISTS public.activity_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone_number TEXT NOT NULL,
  user_name TEXT,
  action_type TEXT NOT NULL,
  target_resource TEXT,
  status TEXT NOT NULL CHECK (status IN ('allowed', 'denied')),
  details TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_created
  ON public.activity_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_activity_logs_user_created
  ON public.activity_logs (phone_number, created_at DESC);

-- Enable Row Level Security on all public tables so anon/authenticated Data API has no unauthenticated access;
-- server-side queries use Supabase service_role secret key which bypasses RLS.
ALTER TABLE public.wa_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;
