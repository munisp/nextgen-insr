"""Product simulator (W5-D, 2026-11-30) - what-if runs against the real
kernels with simulation labelling everywhere. See product.py docstring."""

from .persistence import (
    InMemorySimRunStore,
    PgSimRunStore,
    SimRunStore,
    persist_simulation,
)
from .product import (
    DEFAULT_N_PATHS,
    SIMULATION_DISCLAIMER,
    SIMULATION_LABELS,
    TICKET_LOSS_DISTRIBUTION,
    GiProductSpec,
    LifeProductSpec,
    SimulationCapabilityError,
    SimulationSpecError,
    loss_ratio_percentile,
    run_product_simulation,
    simulate_gi_product,
    simulate_life_product,
)

__all__ = [
    "DEFAULT_N_PATHS",
    "SIMULATION_DISCLAIMER",
    "SIMULATION_LABELS",
    "TICKET_LOSS_DISTRIBUTION",
    "GiProductSpec",
    "InMemorySimRunStore",
    "LifeProductSpec",
    "PgSimRunStore",
    "SimRunStore",
    "SimulationCapabilityError",
    "SimulationSpecError",
    "loss_ratio_percentile",
    "persist_simulation",
    "run_product_simulation",
    "simulate_gi_product",
    "simulate_life_product",
]
