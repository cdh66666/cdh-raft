CREATE TABLE device_page_versions (
  page_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  instance_id uuid NOT NULL UNIQUE,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  html text NOT NULL CHECK (octet_length(html) BETWEEN 1 AND 81920),
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id,revision)
);
--> statement-breakpoint
CREATE INDEX device_pages_channel ON device_page_versions(channel_id, published_at DESC);
