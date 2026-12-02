CREATE TABLE IF NOT EXISTS site_theme_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id=1),
  mode text NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto','manual')),
  theme_key text NOT NULL DEFAULT 'default' CHECK (theme_key IN ('default','tet','women_day','liberation','children_day','national_day','sale_99','sale_1010','vietnam_women','sale_1111','black_friday','sale_1212','christmas','new_year')),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO site_theme_settings(id) VALUES (1) ON CONFLICT (id) DO NOTHING;
