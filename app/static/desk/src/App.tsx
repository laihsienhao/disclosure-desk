import { useCallback, useEffect, useState } from 'react';
import EmptyState from '@atlaskit/empty-state';
import { api, rovoAvailable } from './api';
import { errorMessage, guardCode } from './lib/errors';
import type { CaseRow } from './lib/types';
import { CaseList } from './CaseList';
import { CaseWorkspace } from './CaseWorkspace';
import { FirstRun } from './components/FirstRun';
import { DISCLAIMER, ErrorMessage, Loading, RovoContext } from './components/common';

type Route = { page: 'list' } | { page: 'case'; caseId: string };
type Access = 'checking' | 'ok' | 'no-group' | 'not-member';

export function App() {
  const [route, setRoute] = useState<Route>({ page: 'list' });
  const [access, setAccess] = useState<Access>('checking');
  const [cases, setCases] = useState<CaseRow[] | undefined>();
  const [error, setError] = useState<unknown>();
  const [refusal, setRefusal] = useState('');
  const [rovo, setRovo] = useState(false);

  const loadCases = useCallback(async () => {
    setError(undefined);
    try {
      setCases(await api.listCases());
      setAccess('ok');
    } catch (e) {
      // Branch on the guard's typed code. AUTH_UNVERIFIED (lookup failed) is an error to retry, not a refusal.
      const code = guardCode(e);
      setRefusal(errorMessage(e));
      if (code === 'NO_CASE_TEAM_GROUP') setAccess('no-group');
      else if (code === 'NOT_A_MEMBER') setAccess('not-member');
      else { setAccess('ok'); setError(e); }
    }
  }, []);

  useEffect(() => { void loadCases(); }, [loadCases]);
  useEffect(() => { void rovoAvailable().then(setRovo); }, []);

  let body;
  if (access === 'checking') body = <Loading label="Loading cases" />;
  else if (access === 'no-group') {
    // The guard fails closed with no case-team group; there is no admin bypass.
    body = <FirstRun access="no-group" refusal={refusal} />;
  } else if (access === 'not-member') {
    body = (
      <EmptyState
        headingLevel={2}
        header="Case team only"
        description={
          <>
            <span style={{ display: 'block' }}>Only members of the case team can open cases. Ask your privacy lead or a site admin to add you to the group.</span>
            <span style={{ display: 'block', marginTop: 8 }}>If you are in the group already, ask an admin to check the group chosen in Disclosure Desk settings.</span>
            <span className="dd-subtlest" style={{ display: 'block', marginTop: 8 }}>{refusal}</span>
          </>
        }
      />
    );
  } else if (route.page === 'case') {
    body = <CaseWorkspace caseId={route.caseId} onBack={() => { setRoute({ page: 'list' }); void loadCases(); }} />;
  } else {
    body = (
      <>
        {error !== undefined && <ErrorMessage error={error} title="Could not load cases" onRetry={() => void loadCases()} />}
        {cases && <CaseList cases={cases} onOpen={(caseId) => setRoute({ page: 'case', caseId })} onCreated={(caseId) => { void loadCases(); setRoute({ page: 'case', caseId }); }} />}
      </>
    );
  }

  return (
    <RovoContext.Provider value={{ available: rovo, disable: () => setRovo(false) }}>
      <div className="dd-page">
        {body}
        <footer className="dd-footer">{DISCLAIMER}</footer>
      </div>
    </RovoContext.Provider>
  );
}
