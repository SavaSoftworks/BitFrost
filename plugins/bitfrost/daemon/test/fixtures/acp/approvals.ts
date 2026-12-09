// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

export const permission = (toolCallId: string) => ({
  ask: 'session/request_permission',
  params: {
    sessionId: '$SESSION',
    toolCall: { toolCallId, kind: 'execute', title: 'List files', rawInput: { command: 'ls -a' } },
    options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
  },
})

export const confirm = {
  ask: 'elicitation/create',
  params: {
    sessionId: '$SESSION', mode: 'form', message: 'Allow this write?',
    requestedSchema: { type: 'object', properties: { allow: { type: 'boolean' } } },
  },
}

export const question = {
  ask: 'elicitation/create',
  params: {
    sessionId: '$SESSION', mode: 'form', message: 'Which color?',
    requestedSchema: { type: 'object', properties: { color: { type: 'string' } } },
  },
}

export const agentText = (text: string) => ({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
