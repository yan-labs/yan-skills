"""角色选人顺位属性检查（2026-12-06 晚定稿）：
- 独立复核一律新会话：优先 Neon，其次中档 GPT（Sol/Terra），不用 Fable/Astra/Opus，允许同模型新会话；
- 前端单仅 Neon，不派 GPT；
- 巡检（含 snapshot-patrol）仅 Gemini Neon / Gemini（agy） / Claude Sonnet，不派 GPT。
"""
import itertools
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src'))
import routing  # noqa: E402

MAKERS = ['terra', 'sol', 'astra', 'gemini', 'neon', 'grok', 'fable', 'sonnet', None]
ROUTABLE = [name for name, c in routing.CANDIDATES.items() if c.get('to')]


class RoutingTest(unittest.TestCase):
    def test_review_chain_never_uses_expensive_models_and_always_explains(self):
        for maker, risk, rounds in itertools.product(MAKERS, ['high', 'normal'], [0, 1, 2, 3]):
            chain, escalated = routing.review_chain(maker, risk, rounds)
            self.assertEqual(chain[0], 'neon')
            self.assertEqual(len(chain), len(set(chain)))
            for forbidden in ('fable', 'astra', 'grok'):
                self.assertNotIn(forbidden, chain)
            for size in range(len(ROUTABLE) + 1):
                for up in itertools.combinations(ROUTABLE, size):
                    name, skipped = routing.pick(chain, lambda n: (n in up, '停用'))
                    if name is None:
                        self.assertFalse(set(chain) & set(up))
                        continue
                    self.assertIn(name, up)
                    self.assertEqual([n for n, _ in skipped], chain[:chain.index(name)])
                    text = '\n'.join(routing.explain('review', name, skipped, maker=maker, risk=risk, risk_reason='x', escalated=escalated))
                    self.assertEqual('降级' in text, name not in routing.REVIEW_PRIMARY)

    def test_stage_chains_match_final_rules(self):
        self.assertEqual(routing.review_chain('terra', 'high')[0], ['neon', 'sol', 'terra', 'gemini', 'neon-kollab'])
        self.assertEqual(routing.review_chain('terra', 'normal')[0], ['neon', 'sol', 'terra', 'gemini', 'neon-kollab'])
        self.assertEqual(routing.review_chain('sol', 'high')[0], ['neon', 'terra', 'sol', 'gemini', 'neon-kollab'])
        self.assertEqual(routing.review_chain('neon', 'normal')[0], ['neon', 'sol', 'terra', 'gemini', 'neon-kollab'])
        self.assertEqual(routing.stage_chain('brief')[0], ['neon'])
        self.assertFalse([n for n in routing.stage_chain('brief')[0] if routing.vendor(n) == 'openai'], '前端不得出现 GPT 档')
        self.assertEqual(routing.stage_chain('patrol')[0], ['neon', 'gemini', 'sonnet', 'neon-kollab'])
        self.assertFalse([n for n in routing.stage_chain('patrol')[0] if routing.vendor(n) == 'openai'], '巡检不得出现 GPT 档')

    def test_review_falls_back_to_kollab_when_apily_stopped(self):
        chain, _ = routing.review_chain('terra')
        selected, _ = routing.pick(chain, lambda n: (n == 'neon-kollab', '停用'))
        self.assertEqual(routing.CANDIDATES[selected]['model'], 'kollab-gateway-neon')
        selected, _ = routing.pick(chain, lambda n: (n != 'neon', '停用'))
        self.assertEqual(selected, 'sol')
        selected, _ = routing.pick(chain, lambda n: (True, ''))
        self.assertEqual(routing.CANDIDATES[selected]['model'], 'apily-neon')

    def test_identity_and_risk(self):
        self.assertEqual(routing.identity({'to': 'gpt'}), 'terra')
        self.assertEqual(routing.identity({'to': 'gpt', 'tier': 'astra'}), 'astra')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'fable'}), 'fable')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'sonnet'}), 'sonnet')
        self.assertEqual(routing.identity({'to': 'claude', 'tier': 'opus'}), 'claude-opus')
        self.assertEqual(routing.identity({'to': 'gemini'}), 'gemini')
        self.assertEqual(routing.risk_of({'auth': ['deploy-prod']})[0], 'high')
        self.assertEqual(routing.risk_of({'actions': ['付费']})[0], 'high')
        self.assertEqual(routing.risk_of({}, '把旧数据迁移到新表')[0], 'high')
        self.assertEqual(routing.risk_of({}, '给列表加一个排序按钮')[0], 'normal')
        self.assertEqual(routing.risk_of({}, '搜索 p95 降到 1/100，先实测线上基线')[0], 'normal')
        self.assertEqual(routing.risk_of({}, '修改生产数据的写入开关')[0], 'high')
        self.assertEqual(routing.risk_of({'auth': ['deploy-prod']}, '', 'normal')[0], 'high')
        self.assertEqual(routing.risk_of({'actions': ['付费']}, '', 'normal')[0], 'high')
        self.assertEqual(routing.risk_of({}, '把旧数据迁移到新表', 'normal')[0], 'normal')
        self.assertEqual(routing.risk_of({'auth': ['deploy-test'], 'actions': ['部署']})[0], 'normal')

    def test_unrouted_candidate_is_skipped_with_reason(self):
        routing.CANDIDATES['draft'] = {'label': '还没接的候选', 'vendor': 'x', 'to': None}
        self.addCleanup(routing.CANDIDATES.pop, 'draft')
        unrouted = [n for n, c in routing.CANDIDATES.items() if not c.get('to')]
        self.assertEqual(unrouted, ['draft'])
        name, skipped = routing.pick([*unrouted, 'sol'], lambda n: (True, ''))
        self.assertEqual(name, 'sol')
        self.assertEqual([s[0] for s in skipped], unrouted)
        self.assertTrue(all('未上线' in s[1] for s in skipped))
        front, _ = routing.pick(routing.stage_chain('brief')[0], lambda n: (True, ''))
        self.assertNotEqual(routing.vendor(front), 'openai')
        self.assertEqual(front, 'neon')

    def test_neon_is_routed_with_own_identity_and_channel(self):
        neon, agy = routing.CANDIDATES['neon'], routing.CANDIDATES['gemini']
        self.assertEqual((neon['to'], neon['model'], neon['channel']), ('gemini', 'apily-neon', 'apily'))
        self.assertEqual((agy['to'], agy.get('model'), agy['channel']), ('gemini', None, 'gemini-sub'))
        for route in ('apily-neon', 'kollab-gateway-neon', 'kollab-gateway', 'kollab-gateway-argon'):
            self.assertEqual(routing.identity({'to': 'gemini', 'model': route}), 'neon')
        self.assertEqual(routing.identity({'to': 'gemini'}), 'gemini')
        self.assertEqual(routing.identity({'to': 'gemini', 'model': 'kollab-gateway-copy'}), 'gemini')
        self.assertIn('neon', routing.review_chain('neon', 'high')[0])
        self.assertIn('gemini', routing.review_chain('neon', 'normal')[0])


if __name__ == '__main__':
    unittest.main()
