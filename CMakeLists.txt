cmake_minimum_required(VERSION 3.24)
project(PALForMC VERSION 0.1.0 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
find_package(Qt6 6.8 REQUIRED COMPONENTS Core Gui Quick Qml Network Widgets DBus)
find_package(LayerShellQt REQUIRED)
# Generate the native Qt palette from the same literals used by standalone QML.
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS qml/Theme.qml)
file(STRINGS qml/Theme.qml PAL_COLORS REGEX "^        [a-zA-Z]+: \"#[0-9a-fA-F]+\"")
set(PAL_COLOR_MAP "")
foreach(pair IN LISTS PAL_COLORS)
  string(REGEX REPLACE "^ +([a-zA-Z]+): (\"#[0-9a-fA-F]+\"),?" "{\"\\1\", \\2}," entry "${pair}")
  string(APPEND PAL_COLOR_MAP "${entry}\n")
endforeach()
file(CONFIGURE OUTPUT pal-palette.inc CONTENT "@PAL_COLOR_MAP@")
include_directories("${CMAKE_CURRENT_BINARY_DIR}")

set(PAL_NATIVE native/controller.cpp native/controller.h native/activitymodel.cpp native/activitymodel.h native/citations.h)

qt_add_executable(pal-mc native/main.cpp ${PAL_NATIVE})
target_link_libraries(pal-mc PRIVATE Qt6::Core Qt6::Gui Qt6::Quick Qt6::Qml Qt6::Network Qt6::Widgets Qt6::DBus LayerShellQt::Interface)
target_compile_definitions(pal-mc PRIVATE PAL_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}" PAL_VERSION="${PROJECT_VERSION}")
set_target_properties(pal-mc PROPERTIES INSTALL_RPATH "$ORIGIN")
include(GNUInstallDirs)
find_program(NODE_EXECUTABLE node REQUIRED)

set(PAL_ICON_SIZES 16 22 24 32 48 64 128 256 512)
set(PAL_ICON_OUTPUTS)
foreach(PAL_ICON_SIZE IN LISTS PAL_ICON_SIZES)
  list(APPEND PAL_ICON_OUTPUTS "${CMAKE_CURRENT_BINARY_DIR}/icons/hicolor/${PAL_ICON_SIZE}x${PAL_ICON_SIZE}/apps/pal-mc.png")
endforeach()
add_custom_command(
  OUTPUT ${PAL_ICON_OUTPUTS}
  COMMAND ${NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tools/prepare-icons.mjs
    ${CMAKE_CURRENT_SOURCE_DIR}/assets/pal-mc-emblem.png ${CMAKE_CURRENT_BINARY_DIR}/icons/hicolor pal-mc.png
  DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/assets/pal-mc-emblem.png ${CMAKE_CURRENT_SOURCE_DIR}/tools/prepare-icons.mjs
  COMMENT "Preparing PAL for Minecraft application icons"
  VERBATIM)
add_custom_target(pal-mc-icons ALL DEPENDS ${PAL_ICON_OUTPUTS})

add_custom_target(pal-build-info ALL
  COMMAND ${NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tools/build-info.mjs ${CMAKE_CURRENT_BINARY_DIR}/build-info.json
  BYPRODUCTS ${CMAKE_CURRENT_BINARY_DIR}/build-info.json
  COMMENT "Recording the build identity"
  VERBATIM)
add_dependencies(pal-mc pal-mc-icons)

find_path(NODE_INCLUDE_DIR node_api.h PATH_SUFFIXES node REQUIRED)
add_library(pal-peercred MODULE native/peercred.cpp)
target_include_directories(pal-peercred PRIVATE ${NODE_INCLUDE_DIR})
set_target_properties(pal-peercred PROPERTIES PREFIX "" SUFFIX ".node" AUTOMOC OFF)
add_library(pal-telemetry MODULE native/telemetry.cpp)
target_include_directories(pal-telemetry PRIVATE ${NODE_INCLUDE_DIR})
set_target_properties(pal-telemetry PROPERTIES PREFIX "" SUFFIX ".node" AUTOMOC OFF)
add_executable(pal-report native/report.cpp)
set_target_properties(pal-report PROPERTIES AUTOMOC OFF)
add_executable(pal-workspacefs native/workspacefs.cpp)
set_target_properties(pal-workspacefs PROPERTIES AUTOMOC OFF)

enable_language(C)
file(GLOB PAL_LIBVTERM_SOURCES CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/native/third_party/libvterm/src/*.c)
add_executable(pal-terminal native/terminal/pal-terminal.c ${PAL_LIBVTERM_SOURCES})
set_target_properties(pal-terminal PROPERTIES AUTOMOC OFF C_STANDARD 11)
target_include_directories(pal-terminal PRIVATE native/third_party/libvterm/include native/third_party/libvterm/src)
target_link_libraries(pal-terminal PRIVATE util)

execute_process(COMMAND ${NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tools/stage-runtime.mjs ${CMAKE_CURRENT_BINARY_DIR}/runtime RESULT_VARIABLE PAL_RUNTIME_RESULT)
if(NOT PAL_RUNTIME_RESULT EQUAL 0)
  message(FATAL_ERROR "Could not stage PAL for Minecraft runtime dependencies; run npm ci first")
endif()

include(CTest)
if(BUILD_TESTING)
  find_package(Qt6 REQUIRED COMPONENTS Test)
  qt_add_executable(pal-ui-check tests/ui.cpp ${PAL_NATIVE})
  target_link_libraries(pal-ui-check PRIVATE Qt6::Core Qt6::Gui Qt6::Quick Qt6::Qml Qt6::Network Qt6::Widgets Qt6::DBus Qt6::Test LayerShellQt::Interface)
  target_compile_definitions(pal-ui-check PRIVATE PAL_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}" PAL_VERSION="${PROJECT_VERSION}")

  qt_add_executable(pal-measure-startup tools/measure-startup.cpp ${PAL_NATIVE})
  target_include_directories(pal-measure-startup PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/native)
  target_link_libraries(pal-measure-startup PRIVATE Qt6::Core Qt6::Gui Qt6::Quick Qt6::Qml Qt6::Network Qt6::Widgets Qt6::DBus LayerShellQt::Interface)

  find_program(PAL_QMLTESTRUNNER qmltestrunner HINTS "${QT6_INSTALL_PREFIX}/${QT6_INSTALL_BINS}" REQUIRED)
  add_test(NAME qml COMMAND ${PAL_QMLTESTRUNNER} -input ${CMAKE_CURRENT_SOURCE_DIR}/tests/qml -import ${CMAKE_CURRENT_SOURCE_DIR}/qml)
  set_tests_properties(qml PROPERTIES ENVIRONMENT "QML_XHR_ALLOW_FILE_READ=1;QT_QPA_PLATFORM=offscreen;QT_QUICK_BACKEND=software")
endif()

install(TARGETS pal-mc RUNTIME DESTINATION ${CMAKE_INSTALL_LIBDIR}/pal-mc)
install(PROGRAMS tools/pal-mc DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY qml assets broker protocol DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc
  PATTERN "__pycache__" EXCLUDE
  PATTERN "*.pyc" EXCLUDE
  PATTERN "pal-memory-emitter.py" EXCLUDE
  PATTERN "cere-memory-emitter.py" EXCLUDE
  PATTERN "pal-memory-editor.py" EXCLUDE
  PATTERN "*.kate-swp" EXCLUDE
  PATTERN "*.swp" EXCLUDE)
install(PROGRAMS broker/graph-memory/adapters/fish/pal-memory-emitter.py DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/broker/graph-memory/adapters/fish)
install(PROGRAMS broker/graph-memory/adapters/fish/cere-memory-emitter.py DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/broker/graph-memory/adapters/fish)
install(PROGRAMS broker/graph-memory/adapters/editor/pal-memory-editor.py DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/broker/graph-memory/adapters/editor)
install(FILES tools/setup-litellm.py tools/litellm-lock.txt DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/tools)
install(TARGETS pal-peercred LIBRARY DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/native)
install(TARGETS pal-telemetry LIBRARY DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/native)
install(TARGETS pal-workspacefs RUNTIME DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/native)
install(TARGETS pal-terminal RUNTIME DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/native)
install(FILES native/third_party/libvterm/LICENSE DESTINATION ${CMAKE_INSTALL_DATADIR}/licenses/pal-mc/libvterm)
install(DIRECTORY shell DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc)
install(TARGETS pal-report RUNTIME DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/native)
install(PROGRAMS tools/pal-run tools/pal-telemetry-hooks DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/tools)
install(DIRECTORY ${CMAKE_CURRENT_BINARY_DIR}/runtime/node_modules DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc)
install(FILES package.json package-lock.json ${CMAKE_CURRENT_BINARY_DIR}/build-info.json DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc)
install(FILES packaging/io.github.otectus.PALForMC.desktop DESTINATION ${CMAKE_INSTALL_DATADIR}/applications)
install(PROGRAMS packaging/pal-mc-dolphin.desktop DESTINATION ${CMAKE_INSTALL_DATADIR}/kio/servicemenus)
foreach(PAL_ICON_SIZE IN LISTS PAL_ICON_SIZES)
  install(FILES ${CMAKE_CURRENT_BINARY_DIR}/icons/hicolor/${PAL_ICON_SIZE}x${PAL_ICON_SIZE}/apps/pal-mc.png
    DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/${PAL_ICON_SIZE}x${PAL_ICON_SIZE}/apps)
endforeach()
install(FILES packaging/pal-mc-broker.service DESTINATION ${CMAKE_INSTALL_LIBDIR}/systemd/user)
install(FILES README.md VALIDATION.md CHANGELOG.md DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/pal-mc)
install(DIRECTORY screenshots DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/pal-mc FILES_MATCHING PATTERN "deepslate-*.png")
install(FILES docs/CAPABILITIES.md docs/MINECRAFT.md docs/GUIDE.md docs/WORKBENCH.md docs/PERMISSIONS.md docs/time-awareness.md docs/workspace-telemetry.md docs/PROVIDERS.md docs/FEATURE-MATRIX.md docs/CONVERSATION-STATES.md docs/SERVICES-GATE.md docs/REVIEW-VALIDATION.md DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/pal-mc/docs)
install(DIRECTORY docs/memory docs/providers DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/pal-mc/docs)
install(FILES packaging/memory.env.example DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/packaging)
install(PROGRAMS tools/memory-dependencies.sh DESTINATION ${CMAKE_INSTALL_DATADIR}/pal-mc/tools)
