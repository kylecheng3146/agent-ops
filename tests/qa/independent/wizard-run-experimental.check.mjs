// Pin for QA finding qa:61cbd6bb…:0 on task-41ba45b8-7e64-45a2-b465-8e3cf03c7ba4: the wizard's run profile description
// must, like the README and configuration guide, say run is Experimental and send changes needing more than five criteria
// to subtasks plus `agent-ops batch`. Run by tests/qa/acceptance.mjs from the checkout root.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

export const checks = {
  'wizard-run-description-points-to-batch': async () => {
    const source = await readFile(resolve('packages/cli/src/wizard.ts'), 'utf8');
    const entry = source.match(/value:\s*"run",\s*description:\s*"([^"]*)"/u);
    assert.ok(entry, 'The wizard declares a run profile choice with a description');
    const description = entry[1];
    assert.match(description, /\bExperimental\b/u, 'The run choice is labeled Experimental');
    assert.match(description, /multi-task runs have not yet (?:completed|delivered)[^.;]*reliabl/iu, 'It says multi-task runs are not yet reliable');
    assert.match(description, /more than five acceptance criteria/iu, 'It names changes needing more than five criteria');
    assert.match(description, /subtasks/iu, 'It points such changes to subtasks');
    assert.match(description, /agent-ops batch/u, 'It points such changes to agent-ops batch');
  },
};
