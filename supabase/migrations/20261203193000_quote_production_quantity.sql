CREATE OR REPLACE FUNCTION public.ovrendi_quote_to_job(p_account uuid,p_user uuid,p_quote uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE q public.billet_laser_quotes%ROWTYPE; j public.jobs%ROWTYPE; t public.ovrendi_job_tracking%ROWTYPE; n integer; cust uuid;
BEGIN
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_account::text,17));
 IF NOT EXISTS(SELECT 1 FROM public.accounts WHERE id=p_account AND status='active' AND 'production-board'=ANY(modules) AND ('laser-quoting'=ANY(modules) OR 'job-costing'=ANY(modules))) OR NOT EXISTS(SELECT 1 FROM public.account_users WHERE account_id=p_account AND user_id=p_user AND role IN ('owner','admin','manager')) THEN RETURN jsonb_build_object('error','Quoting and production access required'); END IF;
 SELECT * INTO q FROM public.billet_laser_quotes WHERE account_id=p_account AND id=p_quote;
 IF NOT FOUND OR q.status<>'accepted' THEN RETURN jsonb_build_object('error','Accept the quotation before creating a job'); END IF;
 SELECT * INTO t FROM public.ovrendi_job_tracking WHERE account_id=p_account AND quote_family=q.family_id;
 IF FOUND THEN RETURN jsonb_build_object('job_id',t.job_id,'existing',true); END IF;
 IF EXISTS(SELECT 1 FROM public.billet_laser_quotes WHERE account_id=p_account AND family_id=q.family_id AND revision>q.revision) THEN RETURN jsonb_build_object('error','Use the latest accepted revision'); END IF;
 SELECT sum((x->>'nested')::numeric)::integer INTO n FROM jsonb_array_elements(q.source->'parts') x;
 n:=coalesce((q.result->>'quantity')::integer,n);
 IF n IS NULL OR n<1 THEN RETURN jsonb_build_object('error','The accepted quote has no production quantities'); END IF;
 -- Match only an unambiguous existing customer. Keep the quoted name in the snapshot regardless.
 SELECT min(id::text)::uuid INTO cust FROM public.customers WHERE account_id=p_account AND lower(name)=lower(q.customer) HAVING count(*)=1;
 INSERT INTO public.jobs(account_id,job_number,part_name,quantity,customer_id,material,revision,created_by,notes)
 VALUES(p_account,'JQ-'||upper(left(replace(q.family_id::text,'-',''),12)),coalesce(nullif(q.reference,''),'Laser cutting batch'),n,cust,q.source->>'material',q.revision::text,p_user,'Created from accepted quotation LQ-'||upper(left(q.family_id::text,8))) RETURNING * INTO j;
 INSERT INTO public.ovrendi_job_tracking(job_id,account_id,quote_id,quote_family,snapshot)
 VALUES(j.id,p_account,q.id,q.family_id,jsonb_build_object('customer',q.customer,'reference',q.reference,'revision',q.revision,'source',q.source,'price',q.result->'price','currency',q.result->'currency','estimated_cost',q.result->'basis','production',q.result->'production','accepted_at',q.accepted_at));
 INSERT INTO public.board_entries(account_id,job_id,operation) VALUES(p_account,j.id,'Laser cutting');
 INSERT INTO public.ovrendi_job_events(account_id,job_id,user_id,stage,note) VALUES(p_account,j.id,p_user,'planned','Created from accepted quote');
 RETURN jsonb_build_object('job_id',j.id,'existing',false);
END $$;
