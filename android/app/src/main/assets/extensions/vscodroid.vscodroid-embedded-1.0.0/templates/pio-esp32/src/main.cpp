#include <Arduino.h>

constexpr int LED = 2;

void setup()
{
    Serial.begin(115200);
    pinMode(LED, OUTPUT);
}

void loop()
{
    digitalWrite(LED, !digitalRead(LED));
    Serial.printf("Up for %lu s\n", millis() / 1000);
    delay(1000);
}
