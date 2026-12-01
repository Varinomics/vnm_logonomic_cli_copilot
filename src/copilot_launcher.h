#pragma once

#include "logonomic_cli_addon/adapter_runtime.h"
#include "logonomic_cli_addon/launcher_discovery.h"
#include "logonomic_cli_addon/launcher_utilities.h"

#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace copilot {

std::optional<logonomic::cli_addon::Launcher_invocation> launcher_invocation(
    const logonomic::cli_addon::Launcher_request& launcher,
    std::string_view platform);

std::string_view trim_native_whitespace(std::string_view value);

bool plan_then_autopilot_requested(const logonomic::cli_addon::Environment& environment);

enum class Fresh_session_purpose { INTERACTIVE, STRUCTURED };

// Refuse selectors that could resume history or override the owned prompt.
// Structured sessions also retain control of the workspace and task tools.
bool fresh_session_arguments(
    const std::vector<std::string>& argv, const logonomic::cli_addon::Environment& environment,
    Fresh_session_purpose purpose);

void discover(logonomic::cli_addon::Invocation_context& context);
void recognize(logonomic::cli_addon::Invocation_context& context);
void prepare(logonomic::cli_addon::Invocation_context& context);

} // namespace copilot
