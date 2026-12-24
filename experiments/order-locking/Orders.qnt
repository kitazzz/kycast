// 2 orders for the same SKU. Each asks for 30. No restocking.
// Read, decide and commit are separate so they can interleave.
module Orders {
  pure val initial = 35
  pure val safety = 5
  pure val qty = 30
  pure val ids = Set(1, 2)
  var stock: int
  var pc: int -> str
  var seen: int -> int
  var owner: int
  var event: {order: int, phase: str}

  action init = all {
    stock' = initial,
    pc' = ids.mapBy(_ => "new"),
    seen' = ids.mapBy(_ => 0),
    owner' = 0,
    event' = {order: 0, phase: "init"}
  }

  action readStock(i, locking) = all {
    pc.get(i) == "new",
    owner == 0,
    pc' = pc.set(i, "read"),
    seen' = seen.set(i, stock),
    stock' = stock,
    owner' = if (locking) i else 0,
    event' = {order: i, phase: "read"}
  }

  action decide(i) = all {
    pc.get(i) == "read",
    val ok = seen.get(i) - qty >= safety
    all {
      pc' = pc.set(i, if (ok) "approved" else "rejected"),
      owner' = if (ok) owner else 0,
      seen' = seen, stock' = stock,
      event' = {order: i, phase: if (ok) "decide" else "reject"}
    }
  }

  // Order insertion and the absolute stock update commit together.
  action commit(i) = all {
    pc.get(i) == "approved",
    pc' = pc.set(i, "committed"),
    stock' = seen.get(i) - qty,
    seen' = seen,
    owner' = 0,
    event' = {order: i, phase: "commit"}
  }

  val finished = ids.forall(i => pc.get(i) == "committed" or pc.get(i) == "rejected")
  val count = (if (pc.get(1) == "committed") 1 else 0) + (if (pc.get(2) == "committed") 1 else 0)
  val safe = stock >= safety and stock + count * qty == initial and (not(finished) or count == 1)
  action stop = all {
    finished, pc' = pc, seen' = seen, stock' = stock, owner' = owner, event' = event
  }
  action nextOrder(locking) = {
    nondet i = ids.oneOf()
    any { readStock(i, locking), decide(i), commit(i), stop }
  }
  action step = nextOrder(true)
  action unlocked = nextOrder(false)
}
