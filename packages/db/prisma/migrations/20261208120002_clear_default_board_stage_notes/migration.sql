-- Remove the generated stage assignment text from standing items. Preserve edited notes.
UPDATE "public"."scratchpad_items"
SET "notes" = ''
WHERE "kind" = 'standing'
  AND "notes" LIKE 'Watch my board stage(s): %. Check for new or updated items in my lane and keep open work moving.'
  AND position(chr(10) IN "notes") = 0
  AND position(chr(13) IN "notes") = 0;
