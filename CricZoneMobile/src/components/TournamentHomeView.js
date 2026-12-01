import React, { useMemo, useState, useRef, useEffect } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, RefreshControl, Animated } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { TeamCrest } from './LogoPicker';
import TeamDetailSheet from './TeamDetailSheet';
import { computeGroupStandings, formatNRR } from '../utils/leagueStandings';
import tournamentService from '../utils/tournamentService';

const groupLetter = (i) => String.fromCharCode(65 + i);
const FORMAT_LABEL = { league: 'League', knockout: 'Knockout', quick: 'Quick' };
const norm = (s) => (s || '').toString().trim().replace(/\s+/g, ' ').toLowerCase();

// A section that fades + slides up on mount (built-in Animated — no extra deps).
const AnimatedIn = ({ delay = 0, style, children }) => {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(v, { toValue: 1, duration: 420, delay, useNativeDriver: true }).start();
  }, [v, delay]);
  return (
    <Animated.View style={[style, { opacity: v, transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) }] }]}>
      {children}
    </Animated.View>
  );
};

// The tournament "Home" — a clean, curated hub: hero, live/next match, standings
// preview, TOP PERFORMERS (player of the tournament + top run scorers / wicket
// takers), and a tappable teams grid with overall (all-rounds) records.
//
// Props: { tournament, isOwner, token, onChanged, onGoToTab, refreshing, onRefresh }
const TournamentHomeView = ({ tournament, isOwner = false, token, onChanged, onGoToTab, refreshing, onRefresh }) => {
  const [selectedTeam, setSelectedTeam] = useState(null);
  const [stats, setStats] = useState(null);

  const matches = tournament?.matches || [];
  const groups = tournament?.groups || [];
  const teamNames = tournament?.teamNames || [];
  const teamLogos = tournament?.teamLogos || {};
  const official = tournament?.nrrRule === 'official';

  // Fetch tournament stats (top performers) for the Home.
  useEffect(() => {
    let cancelled = false;
    if (tournament?._id && token) {
      tournamentService.getTournamentStats(tournament._id, token)
        .then((res) => { if (!cancelled) setStats(res?.data || res || {}); })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [tournament?._id, token]);

  // Group standings → table order + a teamName → row lookup (league only).
  const { byTeam, ranked } = useMemo(() => {
    const map = {}; const all = [];
    groups.forEach((teams, gi) => {
      const gm = matches.filter((m) => m.stage === 'group' && m.group === groupLetter(gi));
      computeGroupStandings(gm, teams, { official }).forEach((r) => { map[r.team] = r; all.push(r); });
    });
    all.sort((a, b) => (b.points - a.points) || (b.nrr - a.nrr));
    return { byTeam: map, ranked: all };
  }, [groups, matches, official]);

  // Overall record per team across ALL completed matches (groups + knockout/
  // playoffs), keyed by normalised name — fixes the "group-only wins" count.
  const recordByTeam = useMemo(() => {
    const rec = {};
    const ensure = (t) => (rec[t] = rec[t] || { w: 0, l: 0, p: 0 });
    matches.forEach((m) => {
      if (m.status !== 'completed') return;
      const a = norm(m.teamA?.name), b = norm(m.teamB?.name);
      if (!a || !b || a === b) return;
      ensure(a); ensure(b); rec[a].p++; rec[b].p++;
      const w = norm(m.matchSummary?.winner || (m.result || '').split(' won by ')[0] || '');
      if (w === a) { rec[a].w++; rec[b].l++; }
      else if (w === b) { rec[b].w++; rec[a].l++; }
    });
    return rec;
  }, [matches]);

  // Top performers from stats + a "Player of the Tournament" (impact = runs + 20*wkts).
  const { scorers, takers, best } = useMemo(() => {
    const rs = stats?.topRunScorers || [];
    const wt = stats?.topWicketTakers || [];
    const map = {};
    const key = (p) => `${norm(p.name)}|${norm(p.team)}`;
    rs.forEach((p) => { const k = key(p); map[k] = map[k] || { name: p.name, team: p.team, runs: 0, wkts: 0 }; map[k].runs = p.totalRuns || 0; });
    wt.forEach((p) => { const k = key(p); map[k] = map[k] || { name: p.name, team: p.team, runs: 0, wkts: 0 }; map[k].wkts = p.totalWickets || 0; });
    let top = null;
    Object.values(map).forEach((p) => { p.impact = (p.runs || 0) + (p.wkts || 0) * 20; if (!top || p.impact > top.impact) top = p; });
    return { scorers: rs.slice(0, 3), takers: wt.slice(0, 3), best: top && top.impact > 0 ? top : null };
  }, [stats]);

  const total = matches.length;
  const completed = matches.filter((m) => m.status === 'completed').length;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const live = matches.find((m) => m.status === 'in_progress' || m.status === 'innings_break');
  const next = matches.find((m) => m.status === 'scheduled');
  const feature = live || next;

  // Champion + finished-state — derived from the matches because the stored
  // tournament.status field can be stale. Champion = the "Final" winner (or the
  // top knockout-round winner, or the league table-topper for pure leagues).
  const { champion, runnerUp, isFinished } = useMemo(() => {
    const allDone = matches.length > 0 && matches.every((m) => m.status === 'completed' || m.status === 'abandoned');
    const winnerOf = (m) => m?.matchSummary?.winner || (m?.result || '').split(' won by ')[0] || null;
    const otherTeam = (m, w) => (norm(m?.teamA?.name) === norm(w) ? m?.teamB?.name : m?.teamA?.name) || null;
    const finalM = matches.find((m) => m.status === 'completed' && norm(m.matchLabel) === 'final');
    const koDone = matches.filter((m) => m.stage === 'knockout' && m.status === 'completed').sort((a, b) => (b.round || 0) - (a.round || 0));
    let champ = null, runner = null;
    if (finalM) { champ = winnerOf(finalM); runner = otherTeam(finalM, champ); }
    else if (koDone.length > 0) { champ = winnerOf(koDone[0]); runner = otherTeam(koDone[0], champ); }
    else if (allDone && ranked.length > 0) { champ = ranked[0].team; runner = ranked[1]?.team || null; }
    return { champion: champ, runnerUp: runner, isFinished: allDone && !!champ };
  }, [matches, ranked]);

  const statusPill = isFinished
    ? { t: 'Completed', c: '#047857', bg: '#dcfce7' }
    : live ? { t: 'Live now', c: '#dc2626', bg: '#fef2f2' } : { t: 'In progress', c: '#2563eb', bg: '#eff6ff' };

  return (
    <>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor="#2563eb" /> : undefined}
      >
        {/* Hero (identity + compact meta + slim progress) */}
        <AnimatedIn style={styles.hero}>
          <TeamCrest uri={tournament?.logoUrl} name={tournament?.name || 'T'} size={60} />
          <View style={styles.heroText}>
            <Text style={styles.heroName} numberOfLines={2}>{tournament?.name}</Text>
            <View style={styles.heroMeta}>
              <View style={[styles.pill, { backgroundColor: '#eef2ff' }]}><Text style={[styles.pillText, { color: '#4f46e5' }]}>{FORMAT_LABEL[tournament?.format] || 'Tournament'}</Text></View>
              <View style={[styles.pill, { backgroundColor: statusPill.bg }]}><Text style={[styles.pillText, { color: statusPill.c }]}>{statusPill.t}</Text></View>
            </View>
            <Text style={styles.heroSub} numberOfLines={1}>
              {teamNames.length} teams · {completed}/{total} matches{tournament?.venue ? `  ·  ${tournament.venue}` : ''}
            </Text>
            {total > 0 && pct < 100 ? (
              <View style={styles.heroTrack}><View style={[styles.heroFill, { width: `${pct}%` }]} /></View>
            ) : null}
          </View>
        </AnimatedIn>

        {/* Champions + Runners-up — the shareable headline for a finished tournament */}
        {isFinished && champion ? (
          <AnimatedIn delay={40}>
            <LinearGradient colors={['#fde68a', '#fbbf24', '#f59e0b']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.champCard}>
              <Text style={styles.champLabel}>🏆   CHAMPIONS</Text>
              <View style={styles.champRow}>
                <View style={styles.champCrest}><TeamCrest uri={teamLogos[champion]} name={champion} size={56} /></View>
                <Text style={styles.champName} numberOfLines={1}>{champion}</Text>
              </View>
              {runnerUp ? (
                <View style={styles.runnerRow}>
                  <Text style={styles.runnerLabel}>🥈  Runners-up</Text>
                  <View style={styles.runnerCrest}><TeamCrest uri={teamLogos[runnerUp]} name={runnerUp} size={26} /></View>
                  <Text style={styles.runnerName} numberOfLines={1}>{runnerUp}</Text>
                </View>
              ) : null}
            </LinearGradient>
          </AnimatedIn>
        ) : null}

        {/* Live / Next match */}
        {feature ? (
          <AnimatedIn delay={60}>
            <TouchableOpacity activeOpacity={0.85} onPress={() => onGoToTab && onGoToTab('matches')} style={styles.card}>
              <View style={styles.rowHead}>
                <Text style={styles.cardLabel}>{live ? '🔴  Live now' : 'Next up'}</Text>
                <Text style={styles.link}>Matches ›</Text>
              </View>
              <View style={styles.matchRow}>
                <TeamSide name={feature.teamA?.name} logo={teamLogos[feature.teamA?.name]} />
                <Text style={styles.vs}>vs</Text>
                <TeamSide name={feature.teamB?.name} logo={teamLogos[feature.teamB?.name]} right />
              </View>
              {feature.matchLabel ? <Text style={styles.matchLabel}>{feature.matchLabel}</Text> : null}
            </TouchableOpacity>
          </AnimatedIn>
        ) : null}

        {/* Top performers */}
        {(best || scorers.length > 0 || takers.length > 0) ? (
          <AnimatedIn delay={140}>
            <Text style={styles.sectionTitle}>Top Performers</Text>

            {best ? (
              <View style={styles.potCard}>
                <Text style={styles.potLabel}>★  PLAYER OF THE TOURNAMENT</Text>
                <View style={styles.potRow}>
                  <TeamCrest uri={teamLogos[best.team]} name={best.name} size={46} />
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={styles.potName} numberOfLines={1}>{best.name}</Text>
                    <Text style={styles.potTeam} numberOfLines={1}>{best.team}</Text>
                  </View>
                  <View style={styles.potStats}>
                    {best.runs > 0 ? <View style={styles.potStat}><Text style={styles.potStatN}>{best.runs}</Text><Text style={styles.potStatL}>RUNS</Text></View> : null}
                    {best.wkts > 0 ? <View style={styles.potStat}><Text style={styles.potStatN}>{best.wkts}</Text><Text style={styles.potStatL}>WKTS</Text></View> : null}
                  </View>
                </View>
              </View>
            ) : null}

            {scorers.length > 0 ? (
              <View style={styles.card}>
                <Text style={styles.cardLabel}>Top Run Scorers</Text>
                {scorers.map((p, i) => (
                  <View key={`r${i}`} style={styles.perfRow}>
                    <Text style={[styles.perfRank, i === 0 && styles.perfRankTop]}>{i + 1}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.perfName} numberOfLines={1}>{p.name}</Text>
                      <Text style={styles.perfTeam} numberOfLines={1}>{p.team}</Text>
                    </View>
                    <Text style={styles.perfVal}>{p.totalRuns}<Text style={styles.perfUnit}> runs</Text></Text>
                  </View>
                ))}
              </View>
            ) : null}

            {takers.length > 0 ? (
              <View style={styles.card}>
                <Text style={styles.cardLabel}>Top Wicket Takers</Text>
                {takers.map((p, i) => (
                  <View key={`w${i}`} style={styles.perfRow}>
                    <Text style={[styles.perfRank, i === 0 && styles.perfRankTop]}>{i + 1}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.perfName} numberOfLines={1}>{p.name}</Text>
                      <Text style={styles.perfTeam} numberOfLines={1}>{p.team}</Text>
                    </View>
                    <Text style={styles.perfVal}>{p.totalWickets}<Text style={styles.perfUnit}> wkts</Text></Text>
                  </View>
                ))}
              </View>
            ) : null}
          </AnimatedIn>
        ) : null}

        {/* Teams grid — overall (all-rounds) record */}
        <AnimatedIn delay={180}>
          <View style={styles.rowHead2}>
            <Text style={styles.sectionTitle}>Teams</Text>
            {isOwner ? <Text style={styles.hint}>Tap to edit</Text> : null}
          </View>
          <View style={styles.grid}>
            {teamNames.map((name, i) => {
              const rec = recordByTeam[norm(name)];
              return (
                <View key={name + i} style={styles.gridCell}>
                  <TouchableOpacity style={styles.teamCard} activeOpacity={0.8} onPress={() => setSelectedTeam(name)}>
                    <TeamCrest uri={teamLogos[name]} name={name} size={44} />
                    <Text style={styles.teamName} numberOfLines={1}>{name}</Text>
                    {rec && rec.p > 0 ? (
                      <Text style={styles.teamRec}>{rec.w}W · {rec.l}L</Text>
                    ) : (
                      <Text style={styles.teamRecMuted}>{(tournament?.teamSquads?.[name] || []).length} players</Text>
                    )}
                    {isOwner ? <Text style={styles.teamEdit}>✎</Text> : null}
                  </TouchableOpacity>
                </View>
              );
            })}
          </View>
        </AnimatedIn>

        {/* Subtle brand mark — shared screenshots carry CricZone */}
        <View style={styles.brand}>
          <Text style={styles.brandText}>CricZone</Text>
        </View>
        <View style={{ height: 14 }} />
      </ScrollView>

      <TeamDetailSheet
        visible={!!selectedTeam}
        teamName={selectedTeam}
        tournament={tournament}
        isOwner={isOwner}
        token={token}
        standing={selectedTeam ? byTeam[selectedTeam] : null}
        onClose={() => setSelectedTeam(null)}
        onChanged={onChanged}
      />
    </>
  );
};

const TeamSide = ({ name, logo, right }) => (
  <View style={[styles.teamSide, right && { flexDirection: 'row-reverse' }]}>
    <TeamCrest uri={logo} name={name || '?'} size={38} />
    <Text style={[styles.teamSideName, right && { textAlign: 'right' }]} numberOfLines={1}>{name || 'TBD'}</Text>
  </View>
);

const styles = StyleSheet.create({
  content: { padding: 16, paddingTop: 6 },

  hero: { flexDirection: 'row', gap: 14, backgroundColor: '#fff', borderRadius: 18, padding: 16, alignItems: 'center', borderWidth: 1, borderColor: '#eef2f7' },
  heroText: { flex: 1, gap: 6 },
  heroName: { fontSize: 19, fontWeight: '900', color: '#0f172a' },
  heroMeta: { flexDirection: 'row', gap: 6 },
  heroSub: { fontSize: 12, color: '#94a3b8', fontWeight: '600' },
  heroTrack: { height: 6, borderRadius: 3, backgroundColor: '#f1f5f9', overflow: 'hidden', marginTop: 2 },
  heroFill: { height: '100%', borderRadius: 3, backgroundColor: '#2563eb' },
  pill: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 7 },
  pillText: { fontSize: 11, fontWeight: '800' },

  // Premium gold "Champions" card + silver runner-up (gradient fills the bg).
  champCard: { borderRadius: 18, padding: 16, marginTop: 10, shadowColor: '#f59e0b', shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.3, shadowRadius: 12, elevation: 5 },
  champLabel: { fontSize: 11.5, fontWeight: '900', color: '#78350f', letterSpacing: 1.4, marginBottom: 12 },
  champRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  champCrest: { padding: 3, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.95)' },
  champName: { flex: 1, fontSize: 24, fontWeight: '900', color: '#431407', letterSpacing: 0.3 },
  runnerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14, paddingTop: 12, borderTopWidth: 1, borderTopColor: 'rgba(120,53,15,0.22)' },
  runnerLabel: { fontSize: 11, fontWeight: '800', color: '#7c2d12', letterSpacing: 0.3 },
  runnerCrest: { padding: 2, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.9)', marginLeft: 2 },
  runnerName: { flex: 1, fontSize: 14.5, fontWeight: '900', color: '#7c2d12' },

  brand: { alignItems: 'center', marginTop: 16 },
  brandText: { fontSize: 12.5, fontWeight: '900', color: '#cbd5e1', letterSpacing: 2 },

  card: { backgroundColor: '#fff', borderRadius: 16, padding: 15, marginTop: 10, borderWidth: 1, borderColor: '#eef2f7' },
  cardLabel: { fontSize: 11, fontWeight: '800', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 6 },

  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  rowHead2: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 14, marginBottom: 8 },
  link: { fontSize: 12, fontWeight: '800', color: '#2563eb' },

  matchRow: { flexDirection: 'row', alignItems: 'center' },
  teamSide: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  teamSideName: { flex: 1, fontSize: 14, fontWeight: '800', color: '#0f172a' },
  vs: { fontSize: 12, fontWeight: '800', color: '#cbd5e1', paddingHorizontal: 10 },
  matchLabel: { fontSize: 11, color: '#94a3b8', fontWeight: '700', textAlign: 'center', marginTop: 10 },

  standRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7 },
  standRank: { width: 16, fontSize: 13, fontWeight: '800', color: '#94a3b8', textAlign: 'center' },
  standName: { flex: 1, fontSize: 13.5, fontWeight: '700', color: '#0f172a' },
  standPld: { width: 22, fontSize: 12.5, color: '#64748b', textAlign: 'center', fontWeight: '700' },
  standPts: { width: 30, fontSize: 13.5, color: '#0f172a', textAlign: 'center', fontWeight: '900' },
  standNrr: { width: 52, fontSize: 11.5, color: '#64748b', textAlign: 'right', fontWeight: '700' },
  legend: { alignItems: 'flex-end', marginTop: 4 },
  legendTxt: { fontSize: 10, color: '#cbd5e1', fontWeight: '700' },

  sectionTitle: { fontSize: 16, fontWeight: '900', color: '#0f172a', marginTop: 14, marginBottom: 8 },

  // Player of the tournament
  potCard: { backgroundColor: '#0f172a', borderRadius: 16, padding: 16, marginBottom: 2 },
  potLabel: { fontSize: 10.5, fontWeight: '900', color: '#fbbf24', letterSpacing: 1, marginBottom: 10 },
  potRow: { flexDirection: 'row', alignItems: 'center' },
  potName: { fontSize: 17, fontWeight: '900', color: '#fff' },
  potTeam: { fontSize: 12, fontWeight: '600', color: '#94a3b8', marginTop: 1 },
  potStats: { flexDirection: 'row', gap: 14 },
  potStat: { alignItems: 'center' },
  potStatN: { fontSize: 20, fontWeight: '900', color: '#38bdf8' },
  potStatL: { fontSize: 9, fontWeight: '800', color: '#64748b', letterSpacing: 0.5 },

  // Top scorers / takers rows
  perfRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7 },
  perfRank: { width: 22, height: 22, borderRadius: 7, backgroundColor: '#f1f5f9', color: '#64748b', fontSize: 12, fontWeight: '800', textAlign: 'center', lineHeight: 22, overflow: 'hidden' },
  perfRankTop: { backgroundColor: '#fef3c7', color: '#d97706' },
  perfName: { fontSize: 14, fontWeight: '800', color: '#0f172a' },
  perfTeam: { fontSize: 11, fontWeight: '600', color: '#94a3b8', marginTop: 1 },
  perfVal: { fontSize: 16, fontWeight: '900', color: '#0f172a' },
  perfUnit: { fontSize: 11, fontWeight: '700', color: '#94a3b8' },

  // Teams grid
  hint: { fontSize: 12, color: '#94a3b8', fontWeight: '700' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  gridCell: { width: '31.5%' },
  teamCard: { backgroundColor: '#fff', borderRadius: 14, paddingVertical: 14, paddingHorizontal: 8, alignItems: 'center', gap: 6, borderWidth: 1, borderColor: '#eef2f7' },
  teamName: { fontSize: 12.5, fontWeight: '800', color: '#0f172a', textAlign: 'center' },
  teamRec: { fontSize: 11, color: '#64748b', fontWeight: '700' },
  teamRecMuted: { fontSize: 11, color: '#cbd5e1', fontWeight: '700' },
  teamEdit: { position: 'absolute', top: 7, right: 9, fontSize: 12, color: '#c7d2fe' },
});

export default TournamentHomeView;
