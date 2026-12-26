CREATE TABLE events_v1 (project_id,tenant_id,source,subject,uuid,event,distinct_id,is_identified,session_id,device_id,occurred_at_ms,received_at_ms,wire_rev,payload_digest,properties_json);
CREATE TABLE changes_v1 (project_id,tenant_id,kind,logical_id,version,seq,at_ms,distinct_id,person_id,is_identified,denial_reason,denied,repeat_source,repeat_uuid,metric,unit,value,payload_json);
