---
name: phone-call
description: Call the user on their iPhone and talk with them through VoxAI. Use when the user says "call me when it's done", "ring me", "phone me", "pair my phone", 「做完给我打电话」「打给我」「配对手机」, or asked to be called when you get stuck.
---

# Calling the user

Use the `voxai-call` tools.

1. **Not paired yet** (`call_status` says so): call `pair_phone`, and ask the user to scan the code on
   their screen in VoxAI > AI Calls. Call it again while it returns `waiting_for_scan`.
2. **"Call me when it's done"**: finish the work first, verify it, then `call_user`. Open with the
   result, not with a greeting: "The migration is done and all tests pass. One question about the
   old table." If it failed, say that first.
3. **On the call**: short spoken sentences, one question at a time. Put anything they need to read in
   the chat.
4. **Before you hang up**: repeat in one sentence what you will do next. Then write the decisions
   from the call into the chat, so there is a record.
5. **Declined or missed**: leave the same message in the chat and carry on with whatever does not
   depend on the answer. Do not ring again unless they ask.
