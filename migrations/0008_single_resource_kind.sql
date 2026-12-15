UPDATE resources SET kind = CASE kind
    WHEN 'repository' THEN 'project'
    WHEN 'website' THEN 'tool'
    WHEN 'mcp' THEN 'skill'
    WHEN 'template' THEN 'prompt'
    WHEN 'technical_tip' THEN 'tutorial'
    WHEN 'advertisement' THEN 'tool'
    WHEN 'analysis' THEN 'idea'
    WHEN 'fact' THEN 'idea'
    WHEN 'humor' THEN 'idea'
    WHEN 'other' THEN 'idea'
    WHEN 'unknown' THEN 'idea'
    ELSE kind END,
  metadata = CASE WHEN kind='advertisement' OR
    EXISTS (SELECT 1 FROM json_each(resources.metadata,'$.additional_kinds') WHERE value='advertisement')
    THEN json_set(json_remove(metadata,'$.additional_kinds'),'$.advertisement',json('true'))
    ELSE json_remove(metadata,'$.additional_kinds') END,
  revision=revision+1
WHERE kind NOT IN ('tool','library','skill','model','prompt','tutorial','news','project','idea')
  OR json_type(metadata,'$.additional_kinds') IS NOT NULL;

UPDATE resources SET pending_update = json_set(
    CASE WHEN json_extract(pending_update,'$.kind')='advertisement' OR
      EXISTS (SELECT 1 FROM json_each(resources.pending_update,'$.metadata.additional_kinds') WHERE value='advertisement')
      THEN json_set(json_remove(pending_update,'$.metadata.additional_kinds'),'$.metadata.advertisement',json('true'))
      ELSE json_remove(pending_update,'$.metadata.additional_kinds') END,
    '$.kind', CASE json_extract(pending_update,'$.kind')
      WHEN 'repository' THEN 'project'
      WHEN 'website' THEN 'tool'
      WHEN 'mcp' THEN 'skill'
      WHEN 'template' THEN 'prompt'
      WHEN 'technical_tip' THEN 'tutorial'
      WHEN 'advertisement' THEN 'tool'
      WHEN 'analysis' THEN 'idea'
      WHEN 'fact' THEN 'idea'
      WHEN 'humor' THEN 'idea'
      WHEN 'other' THEN 'idea'
      WHEN 'unknown' THEN 'idea'
      ELSE coalesce(json_extract(pending_update,'$.kind'),kind) END),
  revision=revision+1
WHERE pending_update IS NOT NULL AND (
  json_extract(pending_update,'$.kind') NOT IN ('tool','library','skill','model','prompt','tutorial','news','project','idea')
  OR json_type(pending_update,'$.metadata.additional_kinds') IS NOT NULL);
