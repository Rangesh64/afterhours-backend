-- Run in the same transaction as migration 001, using the portal's database owner.
ALTER TABLE public.portal_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_payment_orders ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
  public.portal_sessions, public.portal_attempts, public.portal_payment_orders
  FROM PUBLIC;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.portal_sessions, public.portal_attempts, public.portal_payment_orders FROM %I',
        api_role
      );
    END IF;
  END LOOP;
END
$$;
