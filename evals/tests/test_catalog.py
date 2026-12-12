"""The checked-in set is fixed, balanced and backed by executable control evidence."""
import re
import unittest
from collections import Counter

from zuse_harbor.curated import CATALOG, SOURCES, QUIXBUGS_GRADER_VERSION, load_catalog


@unittest.skipUnless(CATALOG.exists(), "Collection has not finished yet")
class Catalog(unittest.TestCase):
    def test_frozen_set_has_sixty_unique_qualified_tasks(self):
        catalog = load_catalog()
        self.assertEqual(catalog["grader_versions"]["quixbugs"], QUIXBUGS_GRADER_VERSION)
        rows = catalog["tasks"]
        self.assertEqual(catalog["task_count"], 60)
        self.assertEqual(len(rows), 60)
        self.assertEqual(len({row["id"] for row in rows}), 60)
        self.assertEqual(Counter(row["source"] for row in rows), {"humanevalfix": 30, "quixbugs": 30})
        self.assertEqual(Counter(row["split"] for row in rows), {"development": 50, "held-out": 10})
        for row in rows:
            self.assertRegex(row["task_digest"], r"^[a-f0-9]{64}$")
            for agent, reward in (("oracle", 1), ("nop", 0)):
                control = row["validation"][agent]
                self.assertTrue(control["valid"], row["id"])
                self.assertEqual(control["reward"], reward, row["id"])
                self.assertIsNone(control["exception"], row["id"])
        for source, spec in catalog["sources"].items():
            self.assertEqual(spec["ref"], SOURCES[source]["ref"])
            self.assertTrue(re.fullmatch(r"sha256:[a-f0-9]{64}", spec["ref"]))
