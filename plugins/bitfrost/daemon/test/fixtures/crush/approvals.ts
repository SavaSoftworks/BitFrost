// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

export const permission = (id: string) => ({ permission: {
  id, session_id: '$SID', tool_call_id: `call_${id}`, tool_name: 'view', description: 'Read a file', params: { path: '/etc/hosts' },
} })

export const hook = { hook: { tool_name: 'write', tool_input: { file_path: 'notes.txt', content: 'Notes.' } } }

export const question = { question: {
  id: 'batch', session_id: '$SID', questions: [{ id: 'color', question: 'Which color?', type: 'free_text' }],
} }

export const textPart = (text: string) => ({ type: 'text', data: { text } })
export const assistantMessage = (id: string, ...parts: unknown[]) => ({ emit: {
  type: 'message', payload: { type: 'updated', payload: { id, role: 'assistant', session_id: '$SID', parts } },
} })
