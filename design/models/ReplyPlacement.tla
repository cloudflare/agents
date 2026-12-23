------------------------------ MODULE ReplyPlacement ------------------------------
(* Where a Think turn's output is stored                                            *)
(* Code: packages/agents/src/chat/chat-host.ts (chatTurnDefinition: `placement`,    *)
(* `history`, `storeReply` the cutover, `keep` / the partial at recovery, the       *)
(* BASE / REPLY / DISCARDED checkpoints), chat-functions.ts (answerTool: a tool     *)
(* answer's run names `replyId`), message-reconciler.ts + stored-replies.ts (an     *)
(* incoming message whose id is stored is kept as stored).                          *)
(* One lane: one run at a time. Ids are small numbers; 0 is "none".                 *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxIds, Chunks, MaxOps, MaxResets, MaxClears,
          \* The guards. TRUE in the real configuration; a variant sets one FALSE.
          KeepStored,            \* an incoming message whose id is stored is not written again
          ContinuationExtends,   \* a tool answer's run writes into the reply that asked
          RecoverySameMessage,   \* a recovered reply is rebuilt under the id its stream started
          CutoverAtomic,         \* the reply's upsert and the reply checkpoint are one transaction
          HonoursCheckpoint,     \* a run whose reply checkpoint is set is not answered again
          ClearedWritesNothing,  \* a run a clear reached stores nothing
          TellsStoredId,         \* the chunk frames name the message the reply is stored in
          LogDurable,            \* what a turn streamed is in a durable log, not in memory
          RegenUnderQuestion     \* a regenerated reply is placed under its question

Ids == 1..MaxIds
Other == MaxIds + 1        \* an id a tab was told that is not the stored one
Idle == [kind |-> "none", q |-> 0, reply |-> 0, base |-> 0, made |-> 0, log |-> 0,
         phase |-> "none", ckpt |-> FALSE, told |-> 0, cleared |-> FALSE,
         created |-> {}, resent |-> FALSE, upserted |-> FALSE, afterStore |-> 0]

VARIABLES role, parts, parent, first, leaf, nextId, waiting, run, done, ops, resets, clears
vars == <<role, parts, parent, first, leaf, nextId, waiting, run, done, ops, resets, clears>>

Init ==
  /\ role = [i \in Ids |-> "none"] /\ parts = [i \in Ids |-> 0]
  /\ parent = [i \in Ids |-> 0] /\ first = [i \in Ids |-> "none"]
  /\ leaf = 0 /\ nextId = 1 /\ waiting = {} /\ run = Idle /\ done = {}
  /\ ops = 0 /\ resets = 0 /\ clears = 0

Busy == run.kind # "none"
Stored(i) == role[i] # "none"

\* ---- outside events: something asks for a turn -------------------------------
\* A tab (or saveMessages) sends a user message under id m: a new id, or one
\* that is already stored (a resend, or two messages under one id).
Submit(m) ==
  /\ ~Busy /\ ops < MaxOps
  /\ \/ (m = nextId /\ nextId <= MaxIds)
     \/ (m \in Ids /\ Stored(m))
  /\ run' = [Idle EXCEPT !.kind = "submit", !.q = m, !.phase = "accepted"]
  /\ nextId' = IF m = nextId THEN nextId + 1 ELSE nextId
  /\ ops' = ops + 1
  /\ UNCHANGED <<role, parts, parent, first, leaf, waiting, done, resets, clears>>

\* A client's tool result or approval, or a durable pause's outcome, for the
\* latest reply: the run names the reply (replyId) and its parts (BASE).
Answer ==
  /\ ~Busy /\ ops < MaxOps /\ leaf \in waiting
  /\ run' = [Idle EXCEPT !.kind = "answer", !.reply = leaf, !.base = parts[leaf],
                         !.phase = "placed"]
  /\ waiting' = waiting \ {leaf}
  /\ ops' = ops + 1
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, done, resets, clears>>

\* A regenerate of the reply to question q.
Regenerate(q) ==
  /\ ~Busy /\ ops < MaxOps /\ q \in Ids /\ role[q] = "user"
  /\ \E a \in Ids : role[a] = "assistant" /\ parent[a] = q
  /\ run' = [Idle EXCEPT !.kind = "regen", !.q = q, !.phase = "placed"]
  /\ ops' = ops + 1
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, waiting, done, resets, clears>>

\* A direct continueLastTurn(): a new server-started turn (O6).
ContinueLast ==
  /\ ~Busy /\ ops < MaxOps /\ leaf # 0 /\ role[leaf] = "assistant" /\ leaf \notin waiting
  /\ run' = [Idle EXCEPT !.kind = "continue", !.phase = "placed"]
  /\ ops' = ops + 1
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, waiting, done, resets, clears>>

\* ---- the turn's steps -----------------------------------------------------------
\* The question is placed. A stored id is kept as stored (guard KeepStored).
Place ==
  /\ run.phase = "accepted"
  /\ IF run.cleared
     THEN /\ run' = Idle
          /\ UNCHANGED <<role, parts, parent, first, leaf>>
     ELSE IF ~Stored(run.q)
     THEN /\ role' = [role EXCEPT ![run.q] = "user"]
          /\ parts' = [parts EXCEPT ![run.q] = 1]
          /\ parent' = [parent EXCEPT ![run.q] = leaf]
          /\ first' = [first EXCEPT ![run.q] = "user"]
          /\ leaf' = run.q
          /\ run' = [run EXCEPT !.phase = "placed"]
     ELSE IF KeepStored
     THEN /\ run' = [run EXCEPT !.phase = "placed", !.resent = (leaf # run.q)]
          /\ UNCHANGED <<role, parts, parent, first, leaf>>
     ELSE \* the variant: the incoming message replaces the stored one
          /\ role' = [role EXCEPT ![run.q] = "user"]
          /\ parts' = [parts EXCEPT ![run.q] = parts[run.q] + 1]
          /\ run' = [run EXCEPT !.phase = "placed", !.resent = (leaf # run.q)]
          /\ UNCHANGED <<parent, first, leaf>>
  /\ UNCHANGED <<nextId, waiting, done, ops, resets, clears>>

\* The stream starts: the reply's message id is decided.
Start ==
  /\ run.phase = "placed"
  /\ IF run.kind = "answer" /\ ContinuationExtends
     THEN /\ run' = [run EXCEPT !.phase = "streaming"]
          /\ UNCHANGED nextId
     ELSE /\ nextId <= MaxIds
          /\ run' = [run EXCEPT !.phase = "streaming", !.reply = nextId,
                                !.base = IF run.kind = "answer" THEN 0 ELSE run.base]
          /\ nextId' = nextId + 1
  /\ UNCHANGED <<role, parts, parent, first, leaf, waiting, done, ops, resets, clears>>

\* One chunk: into the durable log, and to the tabs under a message id.
Chunk ==
  /\ run.phase = "streaming" /\ run.made < Chunks
  /\ LET name == IF TellsStoredId \/ run.kind # "answer" THEN run.reply ELSE Other
     IN run' = [run EXCEPT !.made = run.made + 1, !.log = run.log + 1,
                           !.told = IF run.told = 0 THEN name ELSE run.told,
                           !.phase = IF run.made + 1 = Chunks THEN "answered" ELSE "streaming"]
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, waiting, done, ops, resets, clears>>

\* Write message `id` with n parts: a new id is placed, a stored one extended.
Upsert(id, n) ==
  /\ role' = [role EXCEPT ![id] = "assistant"]
  /\ parts' = [parts EXCEPT ![id] = n]
  /\ first' = [first EXCEPT ![id] = IF first[id] = "none" THEN "assistant" ELSE first[id]]
  /\ parent' = IF Stored(id) THEN parent
               ELSE [parent EXCEPT ![id] =
                       IF (run.kind = "regen" /\ RegenUnderQuestion) \/ run.resent
                       THEN run.q ELSE leaf]
  /\ leaf' = id

\* The cutover (storeReply): the reply is stored and the reply checkpoint set.
Store ==
  /\ run.phase = "answered"
  /\ IF run.cleared /\ ClearedWritesNothing
     THEN /\ run' = Idle
          /\ UNCHANGED <<role, parts, parent, first, leaf>>
     ELSE /\ Upsert(run.reply, run.base + run.log)
          /\ run' = [run EXCEPT !.upserted = TRUE,
                                !.created = IF Stored(run.reply) THEN run.created
                                            ELSE run.created \cup {run.reply},
                                !.ckpt = CutoverAtomic,
                                !.phase = IF CutoverAtomic THEN "stored" ELSE "upserted"]
  /\ UNCHANGED <<nextId, waiting, done, ops, resets, clears>>

\* Only without CutoverAtomic: the checkpoint is a second write.
Commit ==
  /\ run.phase = "upserted"
  /\ run' = [run EXCEPT !.ckpt = TRUE, !.phase = "stored"]
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, waiting, done, ops, resets, clears>>

Record == [reply |-> run.reply, expect |-> run.base + Chunks, kind |-> run.kind,
           q |-> run.q, told |-> run.told]

\* The run ends. Its reply may end waiting on a client (a tool call, an approval).
End ==
  /\ run.phase = "stored"
  /\ done' = IF run.cleared THEN done ELSE done \cup {Record}
  /\ \E w \in BOOLEAN : waiting' = IF w /\ ~run.cleared THEN waiting \cup {run.reply} ELSE waiting
  /\ run' = Idle
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, ops, resets, clears>>

\* ---- faults -----------------------------------------------------------------------
\* The isolate goes: memory is lost; the store, the stream log, the checkpoints
\* and what the tabs were shown are not.
Reset ==
  /\ Busy /\ run.phase \in {"accepted", "placed", "streaming", "answered", "upserted", "stored"}
  /\ resets < MaxResets
  /\ run' = [run EXCEPT !.phase = "cut", !.log = IF LogDurable THEN run.log ELSE 0]
  /\ resets' = resets + 1
  /\ UNCHANGED <<role, parts, parent, first, leaf, nextId, waiting, done, ops, clears>>

\* The next attempt of the same run.
Recover ==
  /\ run.phase = "cut"
  /\ IF run.cleared /\ ClearedWritesNothing
     THEN /\ run' = Idle
          /\ UNCHANGED <<role, parts, parent, first, leaf, nextId>>
     ELSE IF run.ckpt /\ HonoursCheckpoint
     THEN \* the reply was stored: nothing is asked again
          /\ run' = [run EXCEPT !.phase = "stored"]
          /\ UNCHANGED <<role, parts, parent, first, leaf, nextId>>
     ELSE IF run.log > 0
     THEN \* keep(): the partial is rebuilt from the log onto its base and stored,
          \* and the model is asked to go on
          LET id == IF RecoverySameMessage THEN run.reply ELSE nextId
          IN /\ (RecoverySameMessage \/ nextId <= MaxIds)
             /\ Upsert(id, run.base + run.log)
             /\ nextId' = IF RecoverySameMessage THEN nextId ELSE nextId + 1
             /\ run' = [run EXCEPT !.reply = id,
                          !.created = IF Stored(id) THEN run.created
                                      ELSE run.created \cup {id},
                          !.afterStore = run.afterStore + (IF run.upserted THEN 1 ELSE 0),
                          !.phase = IF run.made = Chunks THEN "answered" ELSE "streaming"]
     ELSE \* nothing was streamed (or kept): the turn starts again
          /\ run' = [run EXCEPT !.phase = IF run.kind = "submit" THEN "accepted" ELSE "placed",
                                !.reply = IF run.kind = "answer" THEN run.reply ELSE 0,
                                !.afterStore = run.afterStore + (IF run.upserted THEN 1 ELSE 0)]
          /\ UNCHANGED <<role, parts, parent, first, leaf, nextId>>
  /\ UNCHANGED <<waiting, done, ops, resets, clears>>

\* A clear: the conversation is emptied; a run it reaches is marked.
Clear ==
  /\ clears < MaxClears
  /\ role' = [i \in Ids |-> "none"] /\ parts' = [i \in Ids |-> 0]
  /\ parent' = [i \in Ids |-> 0] /\ first' = [i \in Ids |-> "none"]
  /\ leaf' = 0 /\ waiting' = {} /\ done' = {}
  /\ run' = IF Busy THEN [run EXCEPT !.cleared = TRUE] ELSE run
  /\ clears' = clears + 1
  /\ UNCHANGED <<nextId, ops, resets>>

Next ==
  \/ \E m \in Ids : Submit(m)
  \/ Answer \/ ContinueLast \/ (\E q \in Ids : Regenerate(q))
  \/ Place \/ Start \/ Chunk \/ Store \/ Commit \/ End
  \/ Reset \/ Recover \/ Clear

Spec == Init /\ [][Next]_vars

\* ---- the rules ------------------------------------------------------------------
TypeOK ==
  /\ role \in [Ids -> {"none", "user", "assistant"}]
  /\ leaf \in Ids \cup {0} /\ nextId \in 1..(MaxIds + 1)
  /\ run.told \in Ids \cup {0, Other} /\ run.log <= Chunks /\ run.made <= Chunks

\* One reply is one assistant message: a run writes at most one new message, and a
\* tool answer's run makes none (it writes into the reply that asked).
\* Harm: a UI shows a reply cut in two; the model is sent a reply that ends in text.
OneReplyOneMessage ==
  /\ Cardinality(run.created) <= 1
  /\ run.kind = "answer" => run.created = {}

\* A stored message is never replaced by a new one that arrives under its id.
\* Harm: a client rewrites history; a question or a reply silently changes.
NeverOverwritten ==
  \A i \in Ids : /\ role[i] = "user" => parts[i] = 1
                 /\ first[i] \in {"none", role[i]} \/ role[i] = "none"

RECURSIVE HasQuestion(_, _)
HasQuestion(i, n) ==
  IF i = 0 \/ n = 0 THEN FALSE
  ELSE IF role[i] = "user" THEN TRUE ELSE HasQuestion(parent[i], n - 1)

\* No reply without its question: every stored reply has a user message above it.
\* Harm: a cleared chat fills with the old reply; a provider rejects the transcript.
NoReplyWithoutQuestion ==
  \A i \in Ids : role[i] = "assistant" => HasQuestion(parent[i], MaxIds)

\* Streamed shape = stored shape: the message id on a reply's chunk frames is
\* the id it is stored under. Harm: the tab shows a message the server never
\* stores, or shows the stored one twice after a reload.
StreamedIsStored ==
  \A d \in done : d.told \in {0, d.reply}

\* Nothing the model answered is lost at a reset: the stored reply holds all of it.
\* Harm: text the user saw disappears from the transcript.
NothingLost ==
  \A d \in done : Stored(d.reply) => parts[d.reply] >= d.expect

\* A reply that was stored is not answered again.
\* Harm: a second model call, and a second reply or doubled text, after a restart.
NoAnswerAfterStored == run.afterStore = 0

\* A regenerated reply is a sibling of the reply it replaces, under its question.
\* Harm: the regenerated reply is appended after the old one; both are sent to the model.
RegenerateIsSibling ==
  \A d \in done : (d.kind = "regen" /\ Stored(d.reply)) => parent[d.reply] = d.q
====================================================================================
