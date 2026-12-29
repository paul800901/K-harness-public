// The phone needs live conversation/control state, not every historical tool
// output on each reconnect. Full records stay in the same controller and are
// read explicitly when their existing detail view is expanded.
function toolSummary({output, details, patchChanges, ...tool}) {
  const hasPatchChanges = !!patchChanges?.length || (tool.detailsDeferred === true && tool.hasPatchChanges === true);
  return {...tool, detailsDeferred: true, hasPatchChanges};
}

// Running tools continue streaming on the desktop. Unknown states stay live too.
const settled = new Set(['completed', 'failed', 'declined', 'cancelled', 'canceled', 'interrupted']);
export const deferTool = tool => settled.has(tool.status) && !!tool.id;
export const desktopTool = tool => deferTool(tool) ? toolSummary(tool) : tool;
const diffSummary = ({diff, ...record}) => ({...record, diffDeferred: true});

export function remoteStateEvent(event) {
  if (event.type === 'snapshot')
    return {
      ...event,
      state: {
        ...event.state,
        tools: (event.state.tools ?? []).map(toolSummary),
        turnDiffs: (event.state.turnDiffs ?? []).map(diffSummary)
      }
    };
  const changes = {...event.changes};
  if (changes.turnDiffs) changes.turnDiffs = changes.turnDiffs.map(diffSummary);
  if (changes.tools) {
    const delta = changes.tools,
      upsert = (delta.upsert ?? []).filter(op => op.tool).map(op => ({...op, tool: toolSummary(op.tool)}));
    if (delta.remove?.length || delta.order || upsert.length) changes.tools = {...delta, upsert};
    else delete changes.tools;
  }
  return {...event, changes};
}
