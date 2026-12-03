import { strings } from '../strings';

/**
 * The two names of a row action. `visible` is what the button shows: the bare verb, because
 * the row it sits in already says which destination or route it acts on. `accessible` is its
 * `aria-label`: the verb plus the object, so a screen-reader user hears (and a voice-control
 * user can say) which row it belongs to. The accessible name always contains the visible
 * text (WCAG 2.5.3 Label in Name).
 */
export interface ActionLabel {
  visible: string;
  accessible: string;
}

/** The labels of a destination row's actions, inline buttons and menu items alike. */
export interface DestinationActionLabels {
  test: ActionLabel;
  edit: ActionLabel;
  setUrl: ActionLabel;
  replaceUrl: ActionLabel;
  disable: ActionLabel;
  confirmDisable: ActionLabel;
  cancelDisable: ActionLabel;
  enable: ActionLabel;
  delete: ActionLabel;
  confirmDelete: ActionLabel;
  cancelDelete: ActionLabel;
}

/** The labels of a route row's actions. */
export interface RouteActionLabels {
  edit: ActionLabel;
  delete: ActionLabel;
  confirmDelete: ActionLabel;
  cancelDelete: ActionLabel;
}

export function destinationActionLabels({ name }: { name: string }): DestinationActionLabels {
  const disable = strings.disableDestination({ name });
  const deleteName = strings.deleteDestination({ name });
  return {
    test: { visible: strings.rowActionTest, accessible: strings.sendTestTo({ name }) },
    edit: { visible: strings.rowActionEdit, accessible: strings.editDestination({ name }) },
    setUrl: { visible: strings.rowActionSetUrl, accessible: strings.setUrlFor({ name }) },
    replaceUrl: {
      visible: strings.rowActionReplaceUrl,
      accessible: strings.replaceUrlFor({ name }),
    },
    disable: { visible: strings.rowActionDisable, accessible: disable },
    confirmDisable: {
      visible: strings.rowActionConfirmDisable,
      accessible: strings.confirmDisableDestination({ name }),
    },
    cancelDisable: {
      visible: strings.cancelAction,
      accessible: strings.cancelActionNamed({ subject: disable }),
    },
    enable: { visible: strings.rowActionEnable, accessible: strings.enableDestination({ name }) },
    delete: { visible: strings.rowActionDelete, accessible: deleteName },
    confirmDelete: {
      visible: strings.rowActionConfirmDelete,
      accessible: strings.confirmDeleteDestination({ name }),
    },
    cancelDelete: {
      visible: strings.cancelAction,
      accessible: strings.cancelActionNamed({ subject: deleteName }),
    },
  };
}

export function routeActionLabels({ id }: { id: number }): RouteActionLabels {
  const deleteName = strings.deleteRoute({ id });
  return {
    edit: { visible: strings.rowActionEdit, accessible: strings.editRoute({ id }) },
    delete: { visible: strings.rowActionDelete, accessible: deleteName },
    confirmDelete: {
      visible: strings.rowActionConfirmDelete,
      accessible: strings.confirmDeleteRoute({ id }),
    },
    cancelDelete: {
      visible: strings.cancelAction,
      accessible: strings.cancelActionNamed({ subject: deleteName }),
    },
  };
}
