-- A re-invited account gets a new membership. It must not inherit previous shares.
CREATE TABLE plana_chat_access (
  share_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  owner_member TEXT NOT NULL,
  viewer_member TEXT NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (share_id, viewer_member)
);
CREATE INDEX plana_chat_access_viewer ON plana_chat_access(viewer_member);
