const Tournament = require("../models/Tournament");
const Match = require("../models/Match");

// The live feed is identical for every viewer, so cache it briefly in-process.
// Under launch load this collapses the 1000-user poll + per-ball socket refetch
// storm into ~1 DB pass every few seconds. 5s staleness is imperceptible.
let liveCache = { data: null, exp: 0 };
const LIVE_CACHE_TTL = 5000;

// GET /api/live/matches
// Returns every match currently in progress (status in_progress / innings_break)
// whose tournament is public. Used to populate the home-feed live strip and
// any "live matches" lists across the app.
//
// Auth-required: any signed-in user can view public live content. Owner of a
// private tournament still sees their own matches via the existing routes.
//
// The payload is intentionally lean — enough for a card preview (team names,
// runs, wickets, overs, current innings) without dumping full innings rosters.
exports.getLiveMatches = async (req, res) => {
  try {
    // Serve the shared cached feed if fresh (absorbs the poll/socket herd).
    if (liveCache.data && liveCache.exp > Date.now()) {
      return res.json({ success: true, data: liveCache.data });
    }
    // Find ids of public tournaments first. Two-stage rather than $lookup
    // because both collections are independently indexed.
    // Treat anything not explicitly "private" as public: tournaments created
    // before the `visibility` field existed have no value stored (reads back as
    // undefined/null), and the schema default is "public" — so { $ne: "private" }
    // includes those legacy tournaments instead of silently dropping them.
    const publicTournaments = await Tournament.find({ visibility: { $ne: "private" } })
      .select("_id name format")
      .lean();
    if (publicTournaments.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const tournamentById = new Map(publicTournaments.map((t) => [String(t._id), t]));
    const tournamentIds = publicTournaments.map((t) => t._id);

    // Public-feed visibility windows:
    //  • LIVE — an in-progress match shows while it's being scored. If the
    //    scorer goes quiet for 6 hours it's treated as stale and drops off; the
    //    instant they resume (any ball refreshes updatedAt) it reappears. So the
    //    filter is non-destructive — it only hides idle cards.
    //  • COMPLETED — kept based on the TOURNAMENT's state:
    //      – every match in the tournament finished  → keep 2 days, then drop.
    //      – tournament still has unfinished matches  → keep 1 day only.
    const now = Date.now();
    const LIVE_RECENCY_MS = 6 * 60 * 60 * 1000;       // 6h of scorer silence → stale
    const FULL_DONE_MS = 2 * 24 * 60 * 60 * 1000;     // whole tournament done → 2 days
    const PARTIAL_DONE_MS = 1 * 24 * 60 * 60 * 1000;  // tournament still running → 1 day
    const liveSince = new Date(now - LIVE_RECENCY_MS);
    const widestFinishedSince = new Date(now - FULL_DONE_MS);

    // Per-tournament completion: is EVERY match in the tournament finished? A
    // light status-only scan avoids pulling full match docs. A tournament with
    // any scheduled/in-progress match counts as "still running" (partial).
    const statusRows = await Match.find({ tournament: { $in: tournamentIds } })
      .select("tournament status")
      .lean();
    const totalByTournament = new Map();
    const doneByTournament = new Map();
    for (const row of statusRows) {
      const key = String(row.tournament);
      totalByTournament.set(key, (totalByTournament.get(key) || 0) + 1);
      if (row.status === "completed" || row.status === "abandoned") {
        doneByTournament.set(key, (doneByTournament.get(key) || 0) + 1);
      }
    }
    const isTournamentAllDone = (key) => {
      const total = totalByTournament.get(key) || 0;
      return total > 0 && (doneByTournament.get(key) || 0) === total;
    };

    // Candidates: live matches with recent activity, plus completed matches
    // within the WIDEST (2-day) window. Partial-tournament completed matches are
    // narrowed to 1 day after this query.
    const matches = await Match.find({
      tournament: { $in: tournamentIds },
      $or: [
        { status: { $in: ["in_progress", "innings_break"] }, updatedAt: { $gte: liveSince } },
        { status: "completed", updatedAt: { $gte: widestFinishedSince } },
      ],
    })
      .select([
        "tournament", "teamA", "teamB", "status", "totalOvers", "ballsPerOver", "playersPerTeam",
        "innings", "target", "updatedAt", "result", "matchSummary.winner",
        // Stage/group/label so the card can show e.g. "Group A · 3rd Match".
        "stage", "group", "matchLabel",
        // Just the score-shaped fields from each innings; skip rosters.
        "innings1.runs", "innings1.wickets", "innings1.overs", "innings1.battingTeam", "innings1.bowlingTeam",
        "innings2.runs", "innings2.wickets", "innings2.overs", "innings2.battingTeam", "innings2.bowlingTeam",
      ].join(" "))
      .sort({ updatedAt: -1 })
      .lean();

    // Narrow COMPLETED matches per tournament (live ones already passed the 6h
    // recency filter): fully-finished tournaments keep them 2 days (already
    // bounded by the query above); still-running tournaments keep them 1 day.
    const partialCutoff = now - PARTIAL_DONE_MS;
    const visible = matches.filter((m) => {
      if (m.status !== "completed") return true;
      if (isTournamentAllDone(String(m.tournament))) return true;
      return new Date(m.updatedAt).getTime() >= partialCutoff;
    });

    // Match number within its tournament — position in creation order (ObjectId
    // hex sorts chronologically ≈ fixture order). Computed IN-PROCESS from the
    // status scan we already ran, instead of a countDocuments per match (which
    // was an N+1 that melted the DB under the per-ball refetch storm).
    const idsByTournament = new Map();
    for (const row of statusRows) {
      const key = String(row.tournament);
      if (!idsByTournament.has(key)) idsByTournament.set(key, []);
      idsByTournament.get(key).push(String(row._id));
    }
    for (const arr of idsByTournament.values()) arr.sort();
    const matchNumberOf = (m) => {
      const arr = idsByTournament.get(String(m.tournament)) || [];
      const idx = arr.indexOf(String(m._id));
      return idx >= 0 ? idx + 1 : 1;
    };

    const data = visible.map((m) => {
      const t = tournamentById.get(String(m.tournament));
      return {
        _id: m._id,
        tournament: m.tournament,
        tournamentName: t?.name || "",
        tournamentFormat: t?.format || "quick",
        matchNumber: matchNumberOf(m),
        stage: m.stage,
        group: m.group || null,
        matchLabel: m.matchLabel || null,
        teamA: m.teamA,
        teamB: m.teamB,
        status: m.status,
        innings: m.innings,
        target: m.target,
        totalOvers: m.totalOvers,
        ballsPerOver: m.ballsPerOver,
        innings1: m.innings1,
        innings2: m.innings2,
        updatedAt: m.updatedAt,
        result: m.result || "",
        winner: m.matchSummary?.winner || "",
      };
    });

    // Live matches first, then recently finished ones (each newest-first).
    const isLive = (s) => s === "in_progress" || s === "innings_break";
    data.sort((a, b) => {
      const rank = (isLive(a.status) ? 0 : 1) - (isLive(b.status) ? 0 : 1);
      if (rank !== 0) return rank;
      return new Date(b.updatedAt) - new Date(a.updatedAt);
    });

    liveCache = { data, exp: Date.now() + LIVE_CACHE_TTL };
    res.json({ success: true, data });
  } catch (error) {
    console.error("Get live matches error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch live matches." });
  }
};

// Featured tournaments for the dashboard feed. Only tournaments the owner has
// explicitly opted in (`listed: true`) and not made private — so the feed stays
// curated and never fills with test/junk. Shown BEFORE play starts (upcoming)
// and during the event (live / ongoing), with a lightweight payload + each
// tournament's live/completed match counts and a derived status.
let featuredCache = { data: null, exp: 0 };
exports.getFeaturedTournaments = async (req, res) => {
  try {
    if (featuredCache.data && Date.now() < featuredCache.exp) {
      return res.json({ success: true, data: featuredCache.data });
    }

    const tournaments = await Tournament.find({ approved: true, visibility: { $ne: "private" } })
      .select("name logoUrl format status numberOfTeams teamNames venue shareId playersPerTeam totalOvers createdAt updatedAt")
      .sort({ updatedAt: -1 })
      .lean();

    if (!tournaments.length) {
      featuredCache = { data: [], exp: Date.now() + LIVE_CACHE_TTL };
      return res.json({ success: true, data: [] });
    }

    const ids = tournaments.map((t) => t._id);
    const agg = await Match.aggregate([
      { $match: { tournament: { $in: ids } } },
      { $group: {
        _id: "$tournament",
        total: { $sum: 1 },
        live: { $sum: { $cond: [{ $in: ["$status", ["in_progress", "innings_break"]] }, 1, 0] } },
        completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
        lastMatchAt: { $max: "$updatedAt" },
      } },
    ]);
    const byId = {};
    agg.forEach((a) => { byId[String(a._id)] = a; });

    const data = tournaments.map((t) => {
      const m = byId[String(t._id)] || { total: 0, live: 0, completed: 0, lastMatchAt: null };
      // live → a match is on now; completed → every match done; ongoing → some
      // done but none live; upcoming → nothing played yet.
      const status = m.live > 0
        ? "live"
        : (m.total > 0 && m.completed >= m.total)
          ? "completed"
          : (m.completed > 0 ? "ongoing" : "upcoming");
      return {
        _id: t._id,
        name: t.name,
        logoUrl: t.logoUrl || "",
        format: t.format,
        venue: t.venue || "",
        numberOfTeams: t.numberOfTeams || (t.teamNames || []).length,
        totalMatches: m.total,
        liveMatches: m.live,
        completedMatches: m.completed,
        status,
        shareId: t.shareId || null,
        updatedAt: t.updatedAt,
        _lastMatchAt: m.lastMatchAt || null,
      };
    });

    // Hide old finished tournaments: the dashboard feed is for upcoming/live
    // events to follow, so a COMPLETED tournament only lingers for a short grace
    // window (champion stays visible ~2 days) before dropping off.
    const GRACE_MS = 2 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const fresh = data.filter((t) =>
      t.status !== "completed" ||
      (t._lastMatchAt && now - new Date(t._lastMatchAt).getTime() <= GRACE_MS)
    );
    fresh.forEach((t) => { delete t._lastMatchAt; });

    // Order: live → ongoing → upcoming → completed; most-recent within each.
    const rank = { live: 0, ongoing: 1, upcoming: 2, completed: 3 };
    fresh.sort((a, b) => (rank[a.status] - rank[b.status]) || (new Date(b.updatedAt) - new Date(a.updatedAt)));

    featuredCache = { data: fresh, exp: Date.now() + LIVE_CACHE_TTL };
    return res.json({ success: true, data: fresh });
  } catch (error) {
    console.error("Get featured tournaments error:", error);
    return res.status(500).json({ success: false, error: "Failed to fetch tournaments." });
  }
};
