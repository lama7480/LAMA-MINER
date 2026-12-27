CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS system_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  min_withdraw_sats BIGINT NOT NULL DEFAULT 10000 CHECK (min_withdraw_sats > 0),
  default_network_fee_sats BIGINT NOT NULL DEFAULT 1500 CHECK (default_network_fee_sats >= 0),
  referral_commission_bps INTEGER NOT NULL DEFAULT 1000 CHECK (referral_commission_bps BETWEEN 0 AND 5000),
  owner_split_bps INTEGER NOT NULL DEFAULT 5000 CHECK (owner_split_bps >= 0 AND pool_split_bps >= 0 AND owner_split_bps + pool_split_bps = 10000),
  pool_split_bps INTEGER NOT NULL DEFAULT 5000,
  mining_reward_per_hour_sats BIGINT NOT NULL DEFAULT 0 CHECK (mining_reward_per_hour_sats >= 0),
  meta_pixel_id VARCHAR(64) NOT NULL DEFAULT '',
  tiktok_pixel_id VARCHAR(64) NOT NULL DEFAULT '',
  ga_measurement_id VARCHAR(64) NOT NULL DEFAULT '',
  maintenance_mode BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO system_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS platform_pool_state (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  total_gross_revenue_sats BIGINT NOT NULL DEFAULT 0 CHECK (total_gross_revenue_sats >= 0),
  total_operating_costs_sats BIGINT NOT NULL DEFAULT 0 CHECK (total_operating_costs_sats >= 0),
  total_payment_fees_sats BIGINT NOT NULL DEFAULT 0 CHECK (total_payment_fees_sats >= 0),
  owner_balance_sats BIGINT NOT NULL DEFAULT 0 CHECK (owner_balance_sats >= 0),
  user_reward_pool_sats BIGINT NOT NULL DEFAULT 0 CHECK (user_reward_pool_sats >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO platform_pool_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS country_rules (
  country_code CHAR(2) PRIMARY KEY,
  country_name VARCHAR(80) NOT NULL,
  service_status VARCHAR(25) NOT NULL DEFAULT 'allowed' CHECK (service_status IN ('allowed', 'restricted_kyc', 'blocked')),
  min_age SMALLINT NOT NULL DEFAULT 18 CHECK (min_age >= 18),
  requires_tax_disclaimer BOOLEAN NOT NULL DEFAULT TRUE,
  local_notice TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO country_rules (country_code, country_name, service_status, min_age, local_notice) VALUES
  ('GE','Georgia','allowed',18,'BTC rewards are subject to Georgian tax rules.'),
  ('US','United States','allowed',18,'Crypto rewards may be reportable under IRS rules.'),
  ('GB','United Kingdom','allowed',18,'Subject to HMRC cryptoasset rules.'),
  ('DE','Germany','allowed',18,'EU MiCA and German tax rules apply.'),
  ('GR','Greece','allowed',18,'EU MiCA and Greek tax rules apply.'),
  ('KP','North Korea','blocked',18,'Unavailable due to international sanctions.'),
  ('IR','Iran','blocked',18,'Unavailable due to international sanctions.')
ON CONFLICT (country_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(40) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'advertiser', 'admin')),
  country_code CHAR(2) NOT NULL DEFAULT 'US',
  language VARCHAR(10) NOT NULL DEFAULT 'en',
  theme VARCHAR(10) NOT NULL DEFAULT 'dark',
  notifications_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  age_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  terms_accepted_at TIMESTAMPTZ,
  referral_code VARCHAR(24) NOT NULL UNIQUE,
  referred_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  balance_sats BIGINT NOT NULL DEFAULT 0 CHECK (balance_sats >= 0),
  locked_sats BIGINT NOT NULL DEFAULT 0 CHECK (locked_sats >= 0),
  total_earned_sats BIGINT NOT NULL DEFAULT 0 CHECK (total_earned_sats >= 0),
  ad_scale_count INTEGER NOT NULL DEFAULT 0 CHECK (ad_scale_count >= 0),
  points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  daily_streak INTEGER NOT NULL DEFAULT 0 CHECK (daily_streak >= 0),
  last_daily_gift_at DATE,
  last_wheel_spin_at TIMESTAMPTZ,
  vip_tier VARCHAR(20) NOT NULL DEFAULT 'free' CHECK (vip_tier IN ('free', 'silver', 'gold', 'platinum')),
  vip_expires_at TIMESTAMPTZ,
  avatar_frame VARCHAR(30) NOT NULL DEFAULT 'classic_gold',
  profile_bio VARCHAR(200) NOT NULL DEFAULT '',
  birth_date DATE,
  last_birthday_gift_year INTEGER,
  two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  two_factor_secret TEXT,
  mining_active BOOLEAN NOT NULL DEFAULT TRUE,
  mining_started_at TIMESTAMPTZ DEFAULT NOW(),
  last_mining_claim_at TIMESTAMPTZ DEFAULT NOW(),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_login_ip INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_users_ref ON users(referred_by_user_id);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_provider VARCHAR(50) NOT NULL CHECK (wallet_provider IN (
    'Trust Wallet','Binance Wallet','Coinbase Wallet','Exodus','Electrum','Ledger','Trezor',
    'Atomic Wallet','OKX Wallet','MetaMask','Crypto.com Wallet','Phantom Wallet','Blockchain.com Wallet','Bitget Wallet'
  )),
  btc_address VARCHAR(100) NOT NULL,
  address_type VARCHAR(20) NOT NULL,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, btc_address)
);

CREATE TABLE IF NOT EXISTS ads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(140) NOT NULL,
  description TEXT NOT NULL,
  target_url TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL CHECK (duration_seconds BETWEEN 5 AND 120),
  reward_sats BIGINT NOT NULL CHECK (reward_sats > 0),
  advertiser_cost_per_view_sats BIGINT NOT NULL CHECK (advertiser_cost_per_view_sats >= reward_sats),
  total_budget_sats BIGINT NOT NULL CHECK (total_budget_sats > 0),
  reserved_sats BIGINT NOT NULL DEFAULT 0 CHECK (reserved_sats >= 0),
  spent_sats BIGINT NOT NULL DEFAULT 0 CHECK (spent_sats >= 0),
  max_views INTEGER NOT NULL CHECK (max_views > 0),
  views_completed INTEGER NOT NULL DEFAULT 0 CHECK (views_completed >= 0 AND views_completed <= max_views),
  cooldown_hours INTEGER NOT NULL DEFAULT 0 CHECK (cooldown_hours >= 0),
  allow_unlimited BOOLEAN NOT NULL DEFAULT TRUE,
  require_provider_verification BOOLEAN NOT NULL DEFAULT FALSE,
  provider_name VARCHAR(40),
  btcpay_invoice_id VARCHAR(120) UNIQUE,
  checkout_link TEXT,
  payment_status VARCHAR(25) NOT NULL DEFAULT 'pending_payment' CHECK (payment_status IN ('pending_payment','paid','expired','failed')),
  status VARCHAR(20) NOT NULL DEFAULT 'awaiting_payment' CHECK (status IN ('awaiting_payment','active','paused','completed','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (spent_sats + reserved_sats <= total_budget_sats)
);
CREATE INDEX IF NOT EXISTS idx_ads_active ON ads(status, payment_status);

CREATE TABLE IF NOT EXISTS ad_views (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ad_id UUID NOT NULL REFERENCES ads(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_token UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  reserved_cost_sats BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cost_sats >= 0),
  provider_tx_id VARCHAR(120) UNIQUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes'),
  completed_at TIMESTAMPTZ,
  reward_sats BIGINT NOT NULL DEFAULT 0,
  ip_address INET,
  user_agent TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'started' CHECK (status IN ('started','credited','cancelled','expired','rejected'))
);
CREATE INDEX IF NOT EXISTS idx_ad_views_user_status ON ad_views(user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id UUID REFERENCES users(id) ON DELETE SET NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NOT NULL,
  category VARCHAR(30) NOT NULL CHECK (category IN ('survey','offer','campaign','social')),
  reward_sats BIGINT NOT NULL CHECK (reward_sats > 0),
  requires_approval BOOLEAN NOT NULL DEFAULT TRUE,
  survey_questions JSONB,
  max_completions INTEGER CHECK (max_completions IS NULL OR max_completions > 0),
  completions_count INTEGER NOT NULL DEFAULT 0 CHECK (completions_count >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  proof_text TEXT,
  proof_url TEXT,
  survey_answers JSONB,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by_admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  UNIQUE (task_id, user_id)
);

CREATE TABLE IF NOT EXISTS social_ad_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform VARCHAR(30) NOT NULL CHECK (platform IN ('facebook','instagram','tiktok','youtube','telegram','x','whatsapp','discord','reddit','pinterest','linkedin','threads','snapchat','sms','messenger')),
  campaign_type VARCHAR(30) NOT NULL CHECK (campaign_type IN ('video_view','post_engage','page_follow','channel_join','app_install','traffic_click')),
  title VARCHAR(140) NOT NULL,
  description TEXT NOT NULL,
  target_url TEXT NOT NULL,
  reward_per_action_sats BIGINT NOT NULL CHECK (reward_per_action_sats > 0),
  price_per_action_sats BIGINT NOT NULL CHECK (price_per_action_sats >= reward_per_action_sats),
  target_actions INTEGER NOT NULL CHECK (target_actions >= 10),
  completed_actions INTEGER NOT NULL DEFAULT 0 CHECK (completed_actions >= 0),
  gross_budget_sats BIGINT NOT NULL CHECK (gross_budget_sats > 0),
  operating_cost_sats BIGINT NOT NULL DEFAULT 0 CHECK (operating_cost_sats >= 0),
  payment_fee_sats BIGINT NOT NULL DEFAULT 0 CHECK (payment_fee_sats >= 0),
  btcpay_invoice_id VARCHAR(120) UNIQUE,
  checkout_link TEXT,
  payment_status VARCHAR(25) NOT NULL DEFAULT 'pending_payment' CHECK (payment_status IN ('pending_payment','paid','expired','failed')),
  status VARCHAR(25) NOT NULL DEFAULT 'awaiting_payment' CHECK (status IN ('awaiting_payment','active','paused','completed','rejected')),
  linked_task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  utm_source VARCHAR(60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS advertiser_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_or_name VARCHAR(120) NOT NULL,
  contact_email VARCHAR(255) NOT NULL,
  source_platform VARCHAR(30) NOT NULL DEFAULT 'direct',
  utm_campaign VARCHAR(100),
  monthly_budget_sats BIGINT,
  notes TEXT,
  status VARCHAR(25) NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','converted','archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS traffic_attributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  utm_source VARCHAR(60) NOT NULL,
  utm_medium VARCHAR(60),
  utm_campaign VARCHAR(100),
  landing_path VARCHAR(200),
  ip_address INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS media_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  media_type VARCHAR(20) NOT NULL CHECK (media_type IN ('music','tv','video','game')),
  title VARCHAR(160) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  country_code CHAR(2),
  language VARCHAR(20) NOT NULL DEFAULT 'en',
  stream_or_embed_url TEXT NOT NULL,
  thumbnail_url TEXT,
  sponsor_ad_id UUID REFERENCES ads(id) ON DELETE SET NULL,
  min_duration_seconds INTEGER NOT NULL DEFAULT 15 CHECK (min_duration_seconds BETWEEN 5 AND 600),
  reward_sats BIGINT NOT NULL DEFAULT 40 CHECK (reward_sats >= 0),
  cooldown_minutes INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_minutes >= 1),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  total_plays BIGINT NOT NULL DEFAULT 0,
  total_rewards_paid_sats BIGINT NOT NULL DEFAULT 0,
  created_by_admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO media_items (media_type, title, description, stream_or_embed_url, min_duration_seconds, reward_sats, cooldown_minutes, is_enabled)
SELECT 'game','LAMA Gold Rush','Catch falling BTC coins for 15 seconds (funded by ad pool).','game://lama-gold-rush',15,50,30,TRUE
WHERE NOT EXISTS (SELECT 1 FROM media_items WHERE stream_or_embed_url = 'game://lama-gold-rush');

CREATE TABLE IF NOT EXISTS media_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  media_id UUID NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_token UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  game_score INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  reward_sats BIGINT NOT NULL DEFAULT 0,
  ip_address INET,
  status VARCHAR(20) NOT NULL DEFAULT 'started' CHECK (status IN ('started','credited','rejected'))
);

CREATE TABLE IF NOT EXISTS referral_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referred_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_type VARCHAR(20) NOT NULL CHECK (source_type IN ('ad','task','media')),
  source_id UUID NOT NULL,
  base_reward_sats BIGINT NOT NULL CHECK (base_reward_sats > 0),
  commission_sats BIGINT NOT NULL CHECK (commission_sats > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS referral_shares (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform VARCHAR(30) NOT NULL CHECK (platform IN ('facebook','instagram','tiktok','youtube','telegram','x','whatsapp','discord','reddit','pinterest','linkedin','threads','snapchat','sms','messenger')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS btc_deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  btcpay_invoice_id VARCHAR(120) NOT NULL UNIQUE,
  checkout_link TEXT NOT NULL,
  requested_sats BIGINT NOT NULL CHECK (requested_sats > 0),
  settled_sats BIGINT NOT NULL DEFAULT 0 CHECK (settled_sats >= 0),
  status VARCHAR(30) NOT NULL DEFAULT 'New' CHECK (status IN ('New','Processing','Settled','Expired','Invalid')),
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id VARCHAR(150) PRIMARY KEY,
  provider VARCHAR(30) NOT NULL,
  event_type VARCHAR(60) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_provider VARCHAR(50) NOT NULL CHECK (wallet_provider IN (
    'Trust Wallet','Binance Wallet','Coinbase Wallet','Exodus','Electrum','Ledger','Trezor',
    'Atomic Wallet','OKX Wallet','MetaMask','Crypto.com Wallet','Phantom Wallet','Blockchain.com Wallet','Bitget Wallet'
  )),
  btc_address VARCHAR(100) NOT NULL,
  amount_sats BIGINT NOT NULL CHECK (amount_sats > 0),
  network_fee_sats BIGINT NOT NULL CHECK (network_fee_sats >= 0),
  total_deducted_sats BIGINT NOT NULL CHECK (total_deducted_sats = amount_sats + network_fee_sats),
  txid VARCHAR(100),
  btcpay_payout_id VARCHAR(120),
  status VARCHAR(25) NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','processing','completed','rejected','failed')),
  security_verified BOOLEAN NOT NULL DEFAULT FALSE,
  reviewed_by_admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
  rejection_reason TEXT,
  ip_address INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_type VARCHAR(30) NOT NULL CHECK (entry_type IN (
    'ad_reward','task_reward','referral_bonus','mining_reward','music_reward','tv_reward','video_reward','game_reward',
    'daily_gift','wheel_reward','points_conversion','promo_reward','tournament_reward','birthday_gift','vip_purchase',
    'deposit','withdrawal_lock','withdrawal_refund','admin_adjustment'
  )),
  amount_sats BIGINT NOT NULL,
  balance_after_sats BIGINT NOT NULL CHECK (balance_after_sats >= 0),
  reference_type VARCHAR(30),
  reference_id UUID,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger_entries(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_revenue_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type VARCHAR(30) NOT NULL CHECK (source_type IN ('ad_campaign','task_campaign','other_revenue')),
  reference_id UUID,
  gross_revenue_sats BIGINT NOT NULL CHECK (gross_revenue_sats >= 0),
  operating_cost_sats BIGINT NOT NULL CHECK (operating_cost_sats >= 0),
  payment_fee_sats BIGINT NOT NULL CHECK (payment_fee_sats >= 0),
  net_revenue_sats BIGINT NOT NULL CHECK (net_revenue_sats = gross_revenue_sats - operating_cost_sats - payment_fee_sats),
  owner_share_sats BIGINT NOT NULL CHECK (owner_share_sats >= 0),
  user_reward_pool_sats BIGINT NOT NULL CHECK (user_reward_pool_sats >= 0),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (owner_share_sats + user_reward_pool_sats = net_revenue_sats)
);

CREATE TABLE IF NOT EXISTS admin_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type VARCHAR(40) NOT NULL,
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  reference_id UUID,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(40) NOT NULL,
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  txid VARCHAR(100),
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action VARCHAR(80) NOT NULL,
  target_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  previous_value JSONB,
  new_value JSONB,
  reason TEXT NOT NULL,
  ip_address INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(140) NOT NULL,
  description TEXT NOT NULL,
  badge_text VARCHAR(40) NOT NULL DEFAULT 'PROMO',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS promo_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(40) NOT NULL UNIQUE,
  reward_points INTEGER NOT NULL DEFAULT 0 CHECK (reward_points >= 0),
  reward_sats BIGINT NOT NULL DEFAULT 0 CHECK (reward_sats >= 0),
  max_uses INTEGER NOT NULL DEFAULT 100 CHECK (max_uses > 0),
  uses_count INTEGER NOT NULL DEFAULT 0 CHECK (uses_count >= 0),
  expires_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS promo_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promo_id UUID NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (promo_id, user_id)
);

CREATE TABLE IF NOT EXISTS shop_items (
  id VARCHAR(40) PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  description TEXT NOT NULL,
  category VARCHAR(20) NOT NULL CHECK (category IN ('vip','frame','btc_bonus')),
  price_points INTEGER NOT NULL CHECK (price_points > 0),
  vip_tier VARCHAR(20),
  vip_days INTEGER,
  frame_slug VARCHAR(30),
  reward_sats BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
INSERT INTO shop_items (id, name, description, category, price_points, vip_tier, vip_days, frame_slug, reward_sats) VALUES
  ('vip_silver_30','VIP Silver (30 Days)','Silver badge + priority queue','vip',500,'silver',30,NULL,0),
  ('vip_gold_30','VIP Gold (30 Days)','Gold badge + daily streak bonus','vip',1200,'gold',30,NULL,0),
  ('vip_plat_30','VIP Platinum (30 Days)','Platinum crown + top priority','vip',2500,'platinum',30,NULL,0),
  ('frame_crown','Royal Crown Frame','Golden crown profile frame','frame',300,NULL,NULL,'royal_crown',0),
  ('pts_to_btc_100','Convert 1,000 PTS → 100 SAT','Redeem points from 50% Reward Pool','btc_bonus',1000,NULL,NULL,NULL,100)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS achievements (
  code VARCHAR(40) PRIMARY KEY,
  title VARCHAR(100) NOT NULL,
  description TEXT NOT NULL,
  icon VARCHAR(16) NOT NULL,
  reward_points INTEGER NOT NULL DEFAULT 50
);
INSERT INTO achievements (code, title, description, icon, reward_points) VALUES
  ('first_ad','First Ad Watcher','Complete your first verified ad','📺',50),
  ('streak_7','7-Day Miner','Claim daily gifts 7 days in a row','🔥',250),
  ('ref_5','Team Builder','Invite 5 friends','🤝',300),
  ('vip_member','VIP Club','Activate VIP membership','👑',200),
  ('security_2fa','Vault Guard','Enable 2FA security','🛡️',150)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS user_achievements (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  achievement_code VARCHAR(40) NOT NULL REFERENCES achievements(code) ON DELETE CASCADE,
  unlocked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, achievement_code)
);

CREATE TABLE IF NOT EXISTS tournaments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(140) NOT NULL,
  description TEXT NOT NULL,
  prize_pool_sats BIGINT NOT NULL DEFAULT 0 CHECK (prize_pool_sats >= 0),
  prize_points INTEGER NOT NULL DEFAULT 1000 CHECK (prize_points >= 0),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('upcoming','active','ended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tournament_entries (
  tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  score BIGINT NOT NULL DEFAULT 0,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tournament_id, user_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message VARCHAR(300) NOT NULL,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS corporate_partners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  company_name VARCHAR(140) NOT NULL,
  website_url TEXT NOT NULL,
  contact_email VARCHAR(255) NOT NULL,
  country_code CHAR(2) NOT NULL DEFAULT 'US',
  partnership_type VARCHAR(40) NOT NULL CHECK (partnership_type IN ('sponsor','ad_agency','media_network','affiliate_b2b')),
  partner_code VARCHAR(32) UNIQUE,
  revenue_share_bps INTEGER NOT NULL DEFAULT 1500 CHECK (revenue_share_bps BETWEEN 0 AND 5000),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject VARCHAR(160) NOT NULL,
  category VARCHAR(40) NOT NULL CHECK (category IN ('withdrawal','deposit','account_2fa','ads_tasks','other')),
  status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS support_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_role VARCHAR(20) NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION prevent_ledger_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Financial ledger tables are immutable';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_immutable_ledger_entries ON ledger_entries;
CREATE TRIGGER trg_immutable_ledger_entries BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

DROP TRIGGER IF EXISTS trg_immutable_platform_revenue ON platform_revenue_ledger;
CREATE TRIGGER trg_immutable_platform_revenue BEFORE UPDATE OR DELETE ON platform_revenue_ledger FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
-- Idempotent safety adjustments for existing installations.
ALTER TABLE system_settings DROP COLUMN IF EXISTS max_daily_ad_reward_sats;
ALTER TABLE user_wallets ALTER COLUMN is_verified SET DEFAULT FALSE;
