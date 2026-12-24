CREATE TABLE IF NOT EXISTS portal_sessions (
  id text PRIMARY KEY,
  client_id text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS portal_sessions_client_idx ON portal_sessions(client_id);
CREATE TABLE IF NOT EXISTS portal_attempts (
  bucket text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS portal_attempts_expiry_idx ON portal_attempts(expires_at);
CREATE TABLE IF NOT EXISTS portal_payment_orders (
  order_id text PRIMARY KEY,
  client_id text NOT NULL,
  sku text NOT NULL,
  amount integer NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  payment_id text UNIQUE,
  fulfilled_at timestamptz
);
