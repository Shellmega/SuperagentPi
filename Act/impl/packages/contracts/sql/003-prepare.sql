CREATE INDEX trigger_admission_request ON trigger(admission_request_id);
CREATE TABLE space_capacity (
  space_id TEXT PRIMARY KEY REFERENCES space(id),
  open_limit INTEGER NOT NULL DEFAULT 16 CHECK(typeof(open_limit)='integer' AND open_limit>0)
);

INSERT INTO space_capacity(space_id) SELECT id FROM space;
