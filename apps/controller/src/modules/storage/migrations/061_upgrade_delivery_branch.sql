-- Branch de entrega chosen when an ICR is elevated to Commit or PR, resolved at authorization; NULL for older upgrades and Commit to PR.
ALTER TABLE publication_upgrades ADD COLUMN delivery_branch_json TEXT CHECK(delivery_branch_json IS NULL OR
  (json_valid(delivery_branch_json) AND json_extract(delivery_branch_json,'$.kind') IN ('new','existing')));
