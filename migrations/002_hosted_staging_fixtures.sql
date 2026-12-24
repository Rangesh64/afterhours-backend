INSERT INTO clients (email, company_name, password_hash, subscription_tier, role)
VALUES ('alpha@example.test', 'Staging alpha', 'scrypt$487196f28bbb12ecdd03b2c2d399cb27$2533f8f529cc035691be6cbb11f03ca85fd7c32b8a2ef13f6c4ce19bd1d6e3150b0f18fc15655f38806a1900c5b381ff6d9a39d8b3eb21e83c6cec5195aabcc3', 'starter', 'client')
ON CONFLICT (email) DO NOTHING;

INSERT INTO subscriptions (user_email, plan_name, billing_cycle, renewal_date, days_remaining, capacity, credits_balance)
VALUES ('alpha@example.test', 'Staging alpha', 'Monthly', CURRENT_DATE + 30, 30, 'test', 101)
ON CONFLICT (user_email) DO NOTHING;

INSERT INTO activity_logs (user_email, contact, channels, outcome, created_at)
SELECT 'alpha@example.test', 'alpha-only', 'voice', 'test', NOW()
WHERE NOT EXISTS (SELECT 1 FROM activity_logs WHERE user_email = 'alpha@example.test' AND contact = 'alpha-only');

INSERT INTO clients (email, company_name, password_hash, subscription_tier, role)
VALUES ('beta@example.test', 'Staging beta', 'scrypt$21cabcde8f382fa0cd2a59f69bbfb4ae$d0782ba9c96eb699040f7833bfe0349b25ad51b0b8c54fb72585510e30d023a7781d714322a6e3a9a841adf7474786981f868c1525fe057e68234df2e1ca6bd2', 'starter', 'client')
ON CONFLICT (email) DO NOTHING;

INSERT INTO subscriptions (user_email, plan_name, billing_cycle, renewal_date, days_remaining, capacity, credits_balance)
VALUES ('beta@example.test', 'Staging beta', 'Monthly', CURRENT_DATE + 30, 30, 'test', 202)
ON CONFLICT (user_email) DO NOTHING;

INSERT INTO activity_logs (user_email, contact, channels, outcome, created_at)
SELECT 'beta@example.test', 'beta-only', 'voice', 'test', NOW()
WHERE NOT EXISTS (SELECT 1 FROM activity_logs WHERE user_email = 'beta@example.test' AND contact = 'beta-only');
