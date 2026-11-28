// Live check of the per-call tool gate: every centaur-chat tool call is refused, so the agent should
// get a tool error. Remove this file to turn the chat tools back on.
forbid(principal, action == Action::"CallTool", resource)
  when { resource.server == "centaur-chat" };
