-- Installed only on a disposable inspector replica, by the table owner.
-- Every value below is bound by the client after strict literal validation.
-- A PL/pgSQL exception block rolls back just this row. Keep accepted rows
-- in order to detect intra-file conflicts as well as existing keys.
CREATE FUNCTION __SCHEMA__.kb_inspect_import(header text, records text[])
RETURNS TABLE(record_number int, state text, problem text, field text, rule_name text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $kb$
DECLARE
    record_sql text;
    affected bigint;
BEGIN
    record_number := 0;
    FOREACH record_sql IN ARRAY records LOOP
        record_number := record_number + 1;
        BEGIN
            EXECUTE header || record_sql;
            GET DIAGNOSTICS affected = ROW_COUNT;
            IF affected <> 1 THEN
                RAISE EXCEPTION 'Unexpected number of inserted rows';
            END IF;
        EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
            GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, problem = MESSAGE_TEXT,
                                    field = COLUMN_NAME, rule_name = CONSTRAINT_NAME;
            problem := left(problem, 320);
            RETURN NEXT;
        END;
    END LOOP;
END
$kb$;

-- PostgreSQL does not always name a column in a data exception. Convert only
-- the supplied scalar, with the target row type and its actual type modifier.
-- This never repeats the INSERT, evaluates a default, or advances a sequence.
CREATE FUNCTION __SCHEMA__.kb_matches_input(target anyelement, attr text, raw_value text, expected text)
RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $kb$
BEGIN
    PERFORM jsonb_populate_record(target, jsonb_build_object(attr, raw_value));
    RETURN false;
EXCEPTION WHEN data_exception THEN
    RETURN SQLSTATE = expected;
END
$kb$;
