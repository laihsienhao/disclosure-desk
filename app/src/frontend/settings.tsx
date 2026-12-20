import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, { Box, Button, Heading, Inline, Label, Lozenge, SectionMessage, Select, Stack, Text, Textfield, TextArea, Toggle } from '@forge/react';
import { invoke } from '@forge/bridge';
import { newLoop, step } from './loadLoop';
import { DISCLAIMER } from '../engine/pack';


type Refusal = { error: { code: string; message: string } };
type Option = { label: string; value: string };
interface View {
  settings: { caseTeamGroup?: string; caseTeamGroupName?: string; retentionDays: number; defaultRegime: 'EU' | 'UK'; discloseStaffNamesDefault: boolean; idPatterns: string[] };
  groupSource: 'saved' | 'env' | 'none';
  adminInGroup?: boolean;
}
const isRefusal = (v: unknown): v is Refusal => typeof v === 'object' && v !== null && 'error' in v;

function Settings() {
  const [view, setView] = useState<View | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [notAdmin, setNotAdmin] = useState(false);
  const [saved, setSaved] = useState<'team' | 'defaults' | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [group, setGroup] = useState<Option | undefined>();
  const [groupQuery, setGroupQuery] = useState('');
  const [groupOptions, setGroupOptions] = useState<Option[]>([]);
  const [retention, setRetention] = useState('30');
  const [regime, setRegime] = useState<'EU' | 'UK'>('UK');
  const [staffNames, setStaffNames] = useState(false);
  const [patterns, setPatterns] = useState('E-\\d{5}');
  const [spaces, setSpaces] = useState<Option[]>([]);
  const [space, setSpace] = useState<Option | undefined>();
  const [sample, setSample] = useState<{ caseId: string; indexed: number; total: number; ready: boolean; gaveUp?: boolean } | undefined>();
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<string | undefined>();
  const running = useRef(false);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>();

  const call = useCallback(async <T,>(fn: string, payload?: unknown): Promise<T | undefined> => {
    const r = await invoke<T | Refusal>(fn, payload as Record<string, unknown> | undefined);
    if (isRefusal(r)) {
      if (r.error.code === 'NOT_ADMIN') setNotAdmin(true); else setProblem(r.error.message);
      return undefined;
    }
    return r as T;
  }, []);

  const refresh = useCallback(async () => {
    const v = await call<View>('getSettings');
    if (!v) return;
    setView(v);
    const s = v.settings;
    if (s.caseTeamGroup) setGroup({ value: s.caseTeamGroup, label: s.caseTeamGroupName || s.caseTeamGroup });
    setRetention(String(s.retentionDays));
    setRegime(s.defaultRegime);
    setStaffNames(s.discloseStaffNamesDefault);
    setPatterns(s.idPatterns.join('\n'));
  }, [call]);

  useEffect(() => {
    void refresh();
    void call<{ key: string; name: string }[]>('listSpaces').then((k) => k && setSpaces(k.map((x) => ({ label: x.name === x.key ? x.key : `${x.name} (${x.key})`, value: x.key }))));
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [refresh, call]);

  const findGroups = async () => {
    setProblem(undefined);
    const r = await call<Array<{ id: string; name: string }>>('searchGroups', { query: groupQuery });
    if (r) setGroupOptions(r.map((g) => ({ label: g.name, value: g.id })));
  };

  const save = async (which: 'team' | 'defaults') => {
    setBusy(true); setProblem(undefined); setSaved(undefined);
    const days = Number(retention);
    const r = await call<{ saved: true }>('saveSettings', {
      ...(group ? { caseTeamGroup: group.value, caseTeamGroupName: group.label } : {}),
      retentionDays: days, defaultRegime: regime, discloseStaffNamesDefault: staffNames,
      idPatterns: patterns.split('\n').map((s) => s.trim()).filter(Boolean),
    });
    setBusy(false);
    if (r?.saved) { setSaved(which); await refresh(); }
  };

  const poll = (caseId: string) => {
    if (timer.current) clearInterval(timer.current);
    const started = Date.now();
    timer.current = setInterval(async () => {
      const s = await call<{ indexed: number; total: number; ready: boolean }>('sampleStatus', { caseId });
      if (!s) { clearInterval(timer.current); return; }
      const gaveUp = !s.ready && Date.now() - started >= 90_000;
      setSample({ caseId, ...s, ...(gaveUp ? { gaveUp: true } : {}) });
      if (s.ready || gaveUp) clearInterval(timer.current);
    }, 3000);
  };

  type LoadResult = { done: false; busy?: true; pagesDone: number; pagesTotal: number; commentsDone: number; commentsTotal: number } | { done: true; parentPageId: string; caseId: string };
  // One resolver call only works for ~15 s (Forge kills it at 25 s), so keep calling until it says done.
  const loadSample = async () => {
    if (!space || running.current) return;
    running.current = true;
    setLoading(true); setProblem(undefined); setSample(undefined); setProgress('Starting...');
    let loop = newLoop();
    try {
      for (;;) {
        const r = await call<LoadResult>('loadSample', { spaceKey: space.value });
        if (!r) return;
        if (r.done) { setProgress(undefined); setSample({ caseId: r.caseId, indexed: 0, total: 14, ready: false }); poll(r.caseId); return; }
        const v = step(loop, r); loop = v.state;
        if (v.stop) { setProblem(v.stop); return; }
        if (r.busy) { setProgress('Another load is running. Waiting for it...'); await new Promise((res) => setTimeout(res, 2000)); continue; }
        setProgress(r.pagesDone < r.pagesTotal ? `Creating pages ${r.pagesDone} of ${r.pagesTotal}` : `Adding comments ${r.commentsDone} of ${r.commentsTotal}`);
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Loading the sample failed. Press Load sample again to resume.');
    } finally {
      running.current = false;
      setLoading(false);
      setProgress(undefined);
    }
  };

  if (notAdmin) return <SectionMessage appearance="error" title="Admins only"><Text>Only a Confluence admin can change Disclosure Desk settings.</Text></SectionMessage>;
  if (!view) return <Text>Loading settings...</Text>;

  const groupSaved = view.groupSource !== 'none';
  // Lozenges are narrow and cut long text, so each holds a word or two and any sentence goes beside it as plain text.
  const sampleStatus = progress ? <><Lozenge appearance="inprogress">Loading</Lozenge><Text>{progress}</Text></>
    : sample ? (sample.ready ? <><Lozenge appearance="success">Ready</Lozenge><Text>Open Disclosure Desk from the Apps menu and choose the case for Jordan Rivers.</Text></>
      : sample.gaveUp ? <><Lozenge appearance="moved">Still indexing</Lozenge><Text>Confluence search is still catching up. Check again in a few minutes.</Text></>
        : <><Lozenge appearance="inprogress">{`Indexed ${sample.indexed} of ${sample.total}`}</Lozenge><Text>Waiting for Confluence search.</Text></>)
      : null;
  return (
    <Stack space="space.300">
      <Heading size="large">Disclosure Desk settings</Heading>
      {problem ? <SectionMessage appearance="error" title="Something went wrong"><Text>{problem}</Text></SectionMessage> : null}

      <Stack space="space.100">
        <Heading size="small">1. Case team</Heading>
        <Text>Only members of this group can open cases.</Text>
        <Text>{group ? `Current group: ${group.label}` : 'No group chosen yet.'}{view.groupSource === 'env' ? ' (set at install)' : ''}</Text>
        <Inline space="space.100" alignBlock="end">
          <Textfield name="groupQuery" placeholder="Search groups by name" value={groupQuery} onChange={(e: { target: { value?: string } }) => setGroupQuery(e.target.value ?? "")} />
          <Button onClick={findGroups}>Find groups</Button>
        </Inline>
        {groupOptions.length ? <Select inputId="group" options={groupOptions} placeholder="Choose a group" onChange={(o: Option) => setGroup(o)} /> : null}
        {groupSaved && view.adminInGroup === false ? <SectionMessage appearance="warning" title="You are not in this group"><Text>Add yourself to the group to open cases.</Text></SectionMessage> : null}
        <Inline space="space.100" alignBlock="center">
          <Button appearance={groupSaved ? 'default' : 'primary'} isDisabled={busy} onClick={() => void save('team')}>Save case team</Button>
          {saved === 'team' ? <Lozenge appearance="success">Saved</Lozenge> : null}
        </Inline>
      </Stack>

      <Stack space="space.100">
        <Heading size="small">2. Sample case</Heading>
        <Text>Adds a made-up company, Acme Robotics, with 14 pages, comments and a ready case for Jordan Rivers.</Text>
        {!groupSaved ? <Text>Save a case team above to turn this on.</Text> : null}
        <Select inputId="space" options={spaces} placeholder="Choose a space" onChange={(o: Option) => setSpace(o)} />
        <Inline space="space.100" alignBlock="center">
          <Button appearance={groupSaved ? 'primary' : 'default'} isDisabled={!groupSaved || !space || loading} onClick={loadSample}>Load sample</Button>
          {sampleStatus}
        </Inline>
      </Stack>

      <Stack space="space.100">
        <Heading size="small">3. Defaults for new cases</Heading>
        <Label labelFor="retention">Days to keep a case after it is closed</Label>
        <Textfield id="retention" name="retention" value={retention} onChange={(e: { target: { value?: string } }) => setRetention(e.target.value ?? "")} />
        <Label labelFor="regime">Law</Label>
        <Select inputId="regime" options={[{ label: 'UK GDPR', value: 'UK' }, { label: 'EU GDPR', value: 'EU' }]} value={{ label: `${regime} GDPR`, value: regime }} onChange={(o: Option) => setRegime(o.value as 'EU' | 'UK')} />
        <Inline space="space.100" alignBlock="center">
          <Toggle id="staff" isChecked={staffNames} onChange={() => setStaffNames(!staffNames)} />
          <Label labelFor="staff">Show staff names</Label>
        </Inline>
        <Label labelFor="patterns">{'Employee ID formats (advanced): one pattern per line, e.g. E-\\d{5}'}</Label>
        <TextArea id="patterns" name="patterns" value={patterns} onChange={(e: { target: { value?: string } }) => setPatterns(e.target.value ?? "")} />
        <Inline space="space.100" alignBlock="center">
          <Button isDisabled={busy} onClick={() => void save('defaults')}>Save settings</Button>
          {saved === 'defaults' ? <Lozenge appearance="success">Saved</Lozenge> : null}
        </Inline>
      </Stack>
      <Box><Text>{DISCLAIMER}</Text></Box>
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><Settings /></React.StrictMode>);
