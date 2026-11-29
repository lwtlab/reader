# Match the shipped Release configuration during compiler/feature probes too.
# The MSVC deterministic path map must never turn a Debug PDB output into a
# remapped source path during try_compile. Keep all source privacy flags active.
set(CMAKE_TRY_COMPILE_CONFIGURATION Release CACHE STRING "Reader native probe configuration" FORCE)
