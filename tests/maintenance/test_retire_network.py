import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "retire", Path(__file__).parents[2] / "ops" / "acceptance-retire.py"
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
safe = module.permits_stale_project_network
P = "personal-platform-acceptance-12345"

class StaleNetworkTests(unittest.TestCase):
    def test_normal_attached_owned(self):
        self.assertTrue(safe({P + "_default"}, {P + "_default"}, P, False, True))

    def test_stopped_removed_project_network(self):
        self.assertTrue(safe({P + "_default"}, set(), P, False, False))

    def test_running_container_forbidden(self):
        self.assertFalse(safe({P + "_default"}, set(), P, True, False))

    def test_still_existing_network_forbidden(self):
        self.assertFalse(safe({P + "_default"}, set(), P, False, True))

    def test_foreign_network_forbidden(self):
        self.assertFalse(safe({"personal-platform_default"}, set(), P, False, False))

if __name__ == "__main__":
    unittest.main()
