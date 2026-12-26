#include <TargetConditionals.h>
#if TARGET_OS_OSX
#include <Security/Security.h>

// The tests run on the Mac of a person at work. A Keychain call of this process that needs a dialog
// (a locked or missing keychain) fails with errSecInteractionNotAllowed instead of asking that person.
__attribute__((constructor)) static void keychain_stays_silent(void) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  SecKeychainSetUserInteractionAllowed(false);
#pragma clang diagnostic pop
}
#endif
