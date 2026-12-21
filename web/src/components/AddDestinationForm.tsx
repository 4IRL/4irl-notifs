import { useEffect, useRef, useState } from 'react';
import type { FormEvent, JSX } from 'react';

import { ApiError } from '../api/client';
import type {
  CreateDestinationParams,
  DestinationKind,
  DestinationType,
} from '../api/deliveryClient';
import { useLowercaseInput } from '../hooks/useLowercaseInput';
import { strings } from '../strings';
import { isValidDestinationName } from '../validation';
import {
  fieldsFor,
  generateSigningSecret,
  isUrlField,
  URL_INPUT_ATTRIBUTES,
  validateField,
} from './destinationFields';
import './DestinationForm.css';

const DESTINATION_TYPES: DestinationType[] = ['ntfy', 'discord', 'webhook'];
/** Health first because it is the default (the Edit form's list is the opposite order). */
const ADD_KIND_OPTIONS: readonly DestinationKind[] = ['health', 'business'];
const SIGNING_SECRET_KEY = 'signing_secret';

/** What the form hands to its owner: the create call and any generated secret to reveal. */
export interface AddDestinationSubmission {
  params: CreateDestinationParams;
  /** The signing secret iff it is exactly the value the Generate button produced. */
  generatedSecret: string | null;
}

interface AddDestinationFormProps {
  onAdd: (submission: AddDestinationSubmission) => Promise<void>;
  onCancel: () => void;
}

/**
 * Add-destination form. Fields depend on the type. Secret inputs are masked
 * (`autocomplete="new-password"`), except the webhook and Discord URLs, which are
 * plain text inputs, and Generate, which fills the signing secret
 * and shows it as plain text until the form is submitted or cancelled. The
 * parent collapses the form on success and renders any reveal outside it.
 */
export function AddDestinationForm({ onAdd, onCancel }: AddDestinationFormProps): JSX.Element {
  const [rawName, setName] = useState('');
  const nameInput = useLowercaseInput({ setValue: setName });
  const [type, setType] = useState<DestinationType>('ntfy');
  const [kind, setKind] = useState<DestinationKind>('health');
  const [values, setValues] = useState<Record<string, string>>({});
  const [generatedSecret, setGeneratedSecret] = useState<string | null>(null);
  const [signingVisible, setSigningVisible] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  const fields = fieldsFor(type);

  function setValue({ key, value }: { key: string; value: string }) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  function handleGenerate() {
    const secret = generateSigningSecret();
    setGeneratedSecret(secret);
    setSigningVisible(true);
    setValue({ key: SIGNING_SECRET_KEY, value: secret });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) {
      return;
    }
    // Enter/Save mid-composition: submit what the field will show.
    const trimmedName = rawName.toLowerCase().trim();
    if (rawName.toLowerCase() !== rawName) {
      setName(rawName.toLowerCase());
    }
    if (!isValidDestinationName(trimmedName)) {
      setError(strings.invalidDestinationName);
      return;
    }

    const config: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const field of fields) {
      const value = values[field.key] ?? '';
      const problem = validateField({ field, value, required: field.requiredOnAdd });
      if (problem !== null) {
        setError(problem);
        return;
      }
      if (field.section === 'config') {
        config[field.key] = value.trim();
      } else if (value !== '') {
        secrets[field.key] = value;
      }
    }

    const signingSecret = secrets[SIGNING_SECRET_KEY];
    const revealed =
      type === 'webhook' && signingSecret !== undefined && signingSecret === generatedSecret
        ? signingSecret
        : null;

    setError(null);
    setSubmitting(true);
    setSigningVisible(false);
    onAdd({ params: { name: trimmedName, type, kind, config, secrets }, generatedSecret: revealed })
      .catch((rejection: unknown) => {
        setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
      })
      .finally(() => {
        setSubmitting(false);
      });
  }

  return (
    <section className="destination-form" aria-labelledby="add-destination-heading">
      <h3 id="add-destination-heading">{strings.addDestinationHeading}</h3>
      <form onSubmit={handleSubmit} noValidate>
        <div className="destination-form__grid">
          <div className="destination-form__field">
            <label htmlFor="add-dest-name">{strings.destNameLabel}</label>
            <input
              ref={nameRef}
              id="add-dest-name"
              type="text"
              placeholder={strings.destNamePlaceholder}
              value={rawName}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              {...nameInput}
            />
          </div>
          <div className="destination-form__field">
            <label htmlFor="add-dest-type">{strings.destTypeLabel}</label>
            <select
              id="add-dest-type"
              value={type}
              onChange={(event) => {
                setType(event.target.value as DestinationType);
                setError(null);
              }}
            >
              {DESTINATION_TYPES.map((option) => (
                <option key={option} value={option}>
                  {strings.destinationTypeLabels[option]}
                </option>
              ))}
            </select>
          </div>
          <div className="destination-form__field">
            <label htmlFor="add-dest-kind">{strings.destKindLabel}</label>
            <select
              id="add-dest-kind"
              aria-describedby="add-dest-kind-hint"
              value={kind}
              onChange={(event) => {
                const picked = ADD_KIND_OPTIONS.find((option) => option === event.target.value);
                if (picked !== undefined) {
                  setKind(picked);
                }
              }}
            >
              {ADD_KIND_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {strings.fillKindLabels[option]}
                </option>
              ))}
            </select>
            <p id="add-dest-kind-hint" className="destination-form__hint">
              {strings.destKindHint}
            </p>
          </div>
          {fields.map((field) => {
            const inputId = `add-dest-${field.key}`;
            const isSigning = field.key === SIGNING_SECRET_KEY;
            const isSecret = field.section === 'secret';
            const masked = isSecret && !(isSigning && signingVisible);
            const inputAttributes = isUrlField(field)
              ? URL_INPUT_ATTRIBUTES
              : {
                  type: masked ? 'password' : 'text',
                  autoComplete: isSecret ? 'new-password' : 'off',
                };
            return (
              <div key={field.key} className="destination-form__field">
                <label htmlFor={inputId}>{field.label}</label>
                <div className="destination-form__row">
                  <input
                    id={inputId}
                    {...inputAttributes}
                    placeholder={isSigning ? strings.destSigningSecretPlaceholder : undefined}
                    value={values[field.key] ?? ''}
                    onChange={(event) => setValue({ key: field.key, value: event.target.value })}
                  />
                  {isSigning && (
                    <button
                      type="button"
                      className="destination-form__button"
                      onClick={handleGenerate}
                    >
                      {strings.destGenerateAction}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <p className="destination-form__hint">{strings.destFieldsHint}</p>
        {error !== null && (
          <p role="alert" className="destination-form__error">
            {error}
          </p>
        )}
        <div className="destination-form__actions">
          <button
            type="submit"
            className="destination-form__button destination-form__button--primary"
            aria-disabled={submitting ? 'true' : undefined}
          >
            {submitting ? strings.addingDestination : strings.addDestinationAction}
          </button>
          <button
            type="button"
            className="destination-form__button destination-form__button--ghost"
            onClick={() => {
              setSigningVisible(false);
              onCancel();
            }}
          >
            {strings.cancelAction}
          </button>
        </div>
      </form>
    </section>
  );
}
