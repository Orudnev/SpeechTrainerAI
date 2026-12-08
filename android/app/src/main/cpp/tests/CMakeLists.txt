cmake_minimum_required(VERSION 3.16)
project(speechtrainer_native_lifecycle_tests LANGUAGES CXX)
enable_testing()
find_package(Threads REQUIRED)
add_executable(speechtrainer_native_lifecycle_tests
    lifecycle_tests.cpp
    ../engine/SpeechEngine.cpp)
target_compile_features(speechtrainer_native_lifecycle_tests PRIVATE cxx_std_14)
target_compile_definitions(speechtrainer_native_lifecycle_tests PRIVATE SPEECHTRAINER_NATIVE_TEST)
target_include_directories(speechtrainer_native_lifecycle_tests PRIVATE ../engine ../third_party/vosk/include)
target_link_libraries(speechtrainer_native_lifecycle_tests PRIVATE Threads::Threads)
add_test(NAME native_vosk_session_lifecycle COMMAND speechtrainer_native_lifecycle_tests)
