import type { JSX, ReactNode } from 'react';

import { strings } from '../strings';
import './AccessSetupSteps.css';

const HOST_PLACEHOLDER = '<host>';

/** A setup step: parts alternate text, bold, text, mono (index 1 is bold, index 3 is code). */
function renderStep({ parts, host }: { parts: readonly string[]; host?: string }): JSX.Element {
  return (
    <>
      {parts.map((part, index) => {
        const key = `${index}:${part}`;
        if (index === 1) {
          return <strong key={key}>{part}</strong>;
        }
        if (index === 3) {
          return (
            <code key={key}>{part === HOST_PLACEHOLDER && host !== undefined ? host : part}</code>
          );
        }
        return <span key={key}>{part}</span>;
      })}
    </>
  );
}

/**
 * The collapsed Cloudflare Service Auth setup guide, shared by the check form and the Access hosts
 * section. `host` replaces the `<host>` placeholder; `children` are extra `<li>` items appended
 * after the two shared steps.
 */
export function AccessSetupSteps({
  host,
  children,
}: {
  host?: string;
  children?: ReactNode;
}): JSX.Element {
  return (
    <details className="access-setup-steps">
      <summary>{strings.accessHostsStepsSummary}</summary>
      <ol>
        <li>{renderStep({ parts: strings.accessHostsStepOpenApp, host })}</li>
        <li>{renderStep({ parts: strings.accessHostsStepPolicy, host })}</li>
        {children}
      </ol>
    </details>
  );
}
