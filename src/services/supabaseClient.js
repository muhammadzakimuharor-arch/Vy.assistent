import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.Supabase_URL;
const supabaseSecretKey = process.env.Supabase_Secret_keys;

if (!supabaseUrl || !supabaseSecretKey) {
  throw new Error(
    'Supabase_URL dan Supabase_Secret_keys wajib dikonfigurasi di environment variables.'
  );
}

export const supabase = createClient(supabaseUrl, supabaseSecretKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});
